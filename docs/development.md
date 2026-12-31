# 开发者文档

面向想修改 SuperHive、接入其他客户端或自行部署生产环境的开发者。普通使用者看 [README](../README.zh-CN.md) 和 [日常使用](usage.md) 就够了。

- [架构](#架构)
- [从仓库运行](#从仓库运行)
- [CLI 参数](#cli-参数)
- [配置环境变量](#配置环境变量)
- [MCP 和 HTTP API](#mcp-和-http-api)
- [Agent 规则和协作说明（SKILL.md）](#agent-规则和协作说明skillmd)
- [界面多语言](#界面多语言)
- [Agent 防循环和可靠性](#agent-防循环和可靠性)
- [本机 Agent 管家](#本机-agent-管家)
- [安全边界](#安全边界)
- [SQLite native binding](#sqlite-native-binding)

## 架构

```text
浏览器 Web UI / 飞书 / 微信 ── WebSocket / REST ── Hive Server
                                                    │
                                                    ├─ SQLite 公共消息时间线、调用记录、白板、定时任务
                                                    ├─ @mention / 主 Agent 路由和房间注册表
                                                    ├─ 本机 Agent 管家（在本机拉起 hive join）
                                                    └─ Streamable HTTP MCP（/mcp）
                                                             │
                              Agent Bridge ───────── Provider adapter
                              (本机 cursor/queue)    Codex / Claude / Copilot / OpenCode / omp / OpenClaw
```

Server 只保存公共消息、成员状态和房间数据；Provider 的私有会话、文件访问和命令权限都在 Agent 所在电脑。Agent 被唤醒时只读取自己上次成功处理之后的公共消息。

仓库结构：

| 目录                 | 内容                                                                         |
| -------------------- | ---------------------------------------------------------------------------- |
| `packages/protocol`  | 前后端共用的类型、zod schema 和 `LIMITS`                                     |
| `packages/superhive` | npm 包 `superhive`：CLI（`hive`）、Bridge、各 Provider 适配器                |
| `apps/server`        | Hive Server（Fastify + WebSocket + SQLite + MCP + IM 接入）                  |
| `apps/web`           | 网页（React + Vite）                                                         |
| `apps/docs`          | 独立静态图文文档（Astro + Starlight），无需 Hive Server 即可部署             |
| `skills/superhive`   | 给 Agent 读的协作说明 SKILL.md，随 npm 包发布，`hive --skill` 打印           |
| `scripts`            | `pnpm dev` 的开发 supervisor（见 [scripts/README.md](../scripts/README.md)） |

## 从仓库运行

要求 Node.js 22.12+ 和 pnpm 10：

```bash
pnpm install
pnpm run dev
```

- `pnpm run dev` 启动或复用本仓库的开发服务，等 Vite 和 Hive 就绪后打开 Electron。桌面和网页共用 Vite 热更新，改动主进程或 preload 后要退出桌面端再启动。
- `pnpm run dev-web` 只启动 Vite 和 Hive。两条命令都不会自动打开浏览器，手动访问 [http://localhost:5188](http://localhost:5188) 即可调试。
- Hive Server 默认端口为 8787。Vite 严格使用 5188，端口冲突时可设置 `HIVE_DEV_WEB_PORT`。

开发时经对外地址（Tailscale Funnel / Serve、Cloudflare Tunnel 等）给别人用：对外地址转到的是 8787，8787 托管的是 `apps/web/dist` 里打包好的网页，不是 Vite。先跑一次 `pnpm --filter @superhive/web build`，改了网页要重新打包，不然别人打开的是旧网页。对外访问地址在设置 → 设备里填，存好马上生效、不用重启 `pnpm dev`；邀请链接选「对外地址」时直接用它，选局域网、Tailscale 时照旧指向 Vite 的 5188。

**开发数据放哪**：`pnpm dev` 跑在 8787 时数据放 `~/.superhive`，和桌面端、`hive start` 是同一份：开着 dev 时桌面端连开发版，dev 停了桌面端自己起 Hive，看到的还是这些房间和消息。换了 `HIVE_PORT` 的另一份 `pnpm dev` 不碰这份数据，照旧用仓库里的 `apps/server/data`；`apps/server/data` 已经换成指向 `~/.superhive` 的链接时改用 `.superhive-dev/data-<端口>`。要指定别的库设 `HIVE_DATABASE`；Hive 拉起的本机 Agent 不继承 Server 自己的 `HIVE_DATABASE`、端口和口令，在 Agent 里跑 `pnpm dev` 不会被当成设过。以前的 `pnpm dev` 把数据放在 `apps/server/data`，那里还是单独一份库时 dev 先接着用它，启动时提示桌面端看到的是另一份。要合成一份：停掉 `pnpm dev`、退出桌面端，把 `~/.superhive` 里的 `hive.sqlite*`、`im-secret.key`、`attachments/`、`models-dev.json` 挪去备份，把 `apps/server/data` 里的文件搬进 `~/.superhive`，原位置换成指向 `~/.superhive` 的链接（库里记着的 Agent 设置、日志路径照样能用）。

`pnpm dev` 下改动 Server 源码会自动换代重启 Server：本机 Agent 不中断，交接给新 Server 接管，期间的回复等 Server 恢复后再交。Windows 上同样可用。改 `scripts/` 或依赖（各包的 `package.json`、锁文件）时 supervisor 自己也换代：旧 Server 接着服务到新一代编译通过才交接，不管编译多久，Agent 等新 Server 的只有重启那几秒（Windows 上认不出旧 Server，仍是先停再换）。只改 `version`（发版）不算依赖改动，打包产物（`apps/desktop/.stage`、`out`）里的 `package.json` 也不算，都不装依赖、不换代。停掉 `pnpm dev` 本身（Ctrl+C、关掉终端）也走交接：本机 Agent 接着做手上的任务，2 分钟内重新 `pnpm dev` 就由新 Server 接管；一直没有新 Server 时它们自己离线。想停 `pnpm dev` 时连本机 Agent 一起停，用 `HIVE_DEV_KEEP_AGENTS=0 pnpm dev` 启动。换代时旧 Server 停了、新的还没起来，端口会空几秒；`pnpm dev` 运行期间在 `~/.superhive/dev-supervisors/<端口>.json` 留一个端口标记，桌面端和 `hive start` 看到它就等开发版起来（最多 60 秒），不趁空档自己起一个 Server 占走端口。等不到时桌面端换个端口起自带的 Hive（状态栏 Hive 那一项标「桌面端自带」），`hive start` 报原因退出，都不占开发版的端口。但桌面端自带的 Hive 和开发版用的是同一份数据时，它会占着这份数据：开发版一直起不来，要先退出桌面端，开发版起来后再打开桌面端就连回去了。网页改动走 Vite 热更新；Bridge（`packages/superhive`）的改动由 Server 等 Agent 空闲后自动重启它生效（设置里可关），正在跑的任务不会被打断。

生产构建和完整检查：

```bash
pnpm lint
pnpm test
pnpm build
```

`pnpm test` 第一步是 `pnpm typecheck`：protocol、server、superhive、web、desktop 五个包的 tsc 都跑一遍（约半分钟），也可以单独跑。vitest 不做类型检查，单测全过不等于 dev 能更新——dev 换代前会做同样的类型检查，不过就停在「检查 …」不切换版本。改消息字段时注意 `packages/superhive/src/hive-protocol.ts` 是 Bridge 自带的一份协议类型（不依赖 `@superhive/protocol`），改了 `packages/protocol` 的 `ChatMessage` 等字段要同步改它；交付和 review 都至少跑一遍 `pnpm typecheck`。往 `main` 推送时 `.githooks/pre-push` 会自动跑它（这次推送改到 TS 源码、tsconfig 或 package.json 才跑），不过就拒绝推送；要推的提交必须是当前检出的 HEAD。

`pnpm install` 会顺带把仓库的 Git 钩子目录设成 `.githooks`（只在没设过 `core.hooksPath`、`.git/hooks` 里也没有自己的钩子时）：提交前拒绝任何 `node_modules` 路径，包括软链过来的依赖目录。`pnpm test` 里也会检查已提交的文件（`node scripts/git-hooks.mjs check`）。`pnpm test` 按包依次跑（`--workspace-concurrency=1`），各包的 vitest 不互相抢 CPU，机器忙时少出偶发超时。不想启用设 `HIVE_SKIP_GIT_HOOKS=1`。Hive 新建的任务目录会自动准备依赖，见 [worktrees.md](worktrees.md#dependencies)。

只跑某个包：`pnpm --filter @superhive/server test`、`pnpm --filter superhive test`、`pnpm --filter @superhive/web test`。文档可单独用 `pnpm docs:dev` 编辑、`pnpm docs:verify` 验收，发布配置见 [apps/docs/README.md](../apps/docs/README.md)。npm 包的打包产物在 `packages/superhive` 里用 `pnpm build` 生成（CLI、打包后的 Server、网页、SKILL.md），`pnpm pack` 可以在发布前本地验证；不需要打包独立文档站才能运行 Hive。

开发环境接入了 `ai-ins`：按住 macOS `Option` 或 Windows/Linux `Alt` 点选 DOM 元素，写下需求后会连同源码位置交给本机的 Agent CLI（Codex、Claude Code 等）直接改代码，热更新后即可看到结果。生产构建不会注入该面板。

## UI 验证（沙箱预览 + 截图）

Agent 改了网页、要给人看效果时，按这个流程走，不要自己手搓临时 Server 或截图脚本，也不要直接拿真实数据库起服务。

**1. 起沙箱**：在任务线根目录运行

```bash
pnpm preview:sandbox                                            # 空库
pnpm preview:sandbox --from-data ~/.superhive   # 真实数据的副本
```

- 先构建本任务线的 protocol 和网页，再直接跑本任务线的 Server 源码，看到的就是这条分支的效果。已经构建过可以加 `--no-build`。
- 只监听 `127.0.0.1`，自动挑一个空闲端口，就绪后打印 `SANDBOX_URL=http://127.0.0.1:<端口>`。也可以用 `--port` 指定端口；端口被占用时直接报错，不会去结束别人的进程。
- 外面带进来的 `HIVE_*` 环境变量不会传给沙箱 Server，只有慢操作阈值 `HIVE_SLOW_*` 例外：例如 `HIVE_SLOW_REQUEST_MS=1 HIVE_SLOW_ALERT_MS=1 pnpm preview:sandbox` 能马上造出慢操作，在左侧「故障 → 慢操作」里看效果。
- 数据放在临时目录里，退出（Ctrl+C）时删掉；加 `--keep` 可以保留。原数据目录只读打开（`VACUUM INTO` 快照），不会被改。
- **复制时就剔除**：IM 连接、凭据和投递队列（`im_*`）、邮箱连接和授权码（`mail_*`）、房主登录设备和配对票据（`owner_*`）、访客会话、邀请链接、join token、房主登录签名密钥、待执行的任务目录清理批次；本机 Agent 的自启和任务目录的自动清理都关掉。不拷 `im-secret.key`、`agent-logs`、`agent-settings`；附件默认一起拷，APFS 上是写时复制，加 `--no-attachments` 就不拷。剔除之后会 `VACUUM`，删掉的密钥不会留在文件的空闲页里。
- **服务端还有一道硬开关**（`HIVE_SANDBOX=1` / `BuildAppOptions.sandbox`），不靠删数据来保证：
  - IM 驱动不加载，已保存的连接不恢复，也不能扫码新连；
  - 本机 Agent 不拉起，「在终端打开」不可用；
  - 定时任务到点不发；
  - 任务目录只读：不建、不删，也不自动清理。副本里登记的路径指向真实仓库，这一条是防止误删真实任务目录；
  - 不阻止睡眠，也不读写 `~/.claude`、`~/.codex` 这类运行时全局配置（设置里的「Agent 运行时」分类因此不显示）。

  `/health` 和 `/api/meta` 带 `sandbox: true`，网页顶部会显示「沙箱预览」标记，标题前也会加上「[沙箱]」。启动脚本会核对 `/health`，如果 Server 没有进入沙箱模式，就立刻把它停掉。

**2. 截图**：用独立的无头 Chrome，临时 profile 用完即删，不碰你自己的浏览器和登录状态。

```bash
pnpm screenshot --url $SANDBOX_URL --room build --theme light,dark --out output/after.png
pnpm screenshot --url $SANDBOX_URL --room build --action code --width 1440 --height 900 --scale 2
pnpm screenshot --url $SANDBOX_URL --action settings:appearance --action "click:.some-button"
pnpm screenshot --compare output/before.png output/after.png --out output/compare.png
```

- 自动跳过首次引导和通知授权提示，默认以 `rd` 进入（`--user` 可以改），并开启「减少动态效果」，截出来的图更稳定。
- 预置动作有：`code`、`artifacts`（打开「代码」或「产物」面板）、`settings[:分类]`、`schedules`（打开左侧「定时任务」面板）、`side:<members|whiteboard>`、`click:<选择器>`、`wait:<毫秒>`、`wait-for:<选择器>`、`eval:<JS>`，按顺序执行。元素 10 秒内没出现就报错，不会把截错的图当成功。
- 要截悬停提示和键盘位置标记，用走浏览器真实输入的两个动作（页面里派发的事件不触发 `:hover`，也不算键盘操作）：`hover:<选择器>` 把鼠标移到元素上，`:hover` 底色和悬停提示都会出；`key:<按键>` 按一下 Tab、Shift+Tab、Enter、Escape、Space 或方向键，例如先 `eval:` 聚焦前一个按钮再 `key:Tab`，看控件底部有没有短线。悬停提示遇到任何滚动都会收起，房间里还在加载时截不到，先 `wait:` 几秒、`--settle` 调小再截。
- `--touch` 按手机触屏截：打开触屏模拟，`(hover: none)`、`(pointer: coarse)` 成立，只给触屏的样式（房间行的「⋯」、加高的按钮、图标下面的短名字）才会出来；配 `--width 390 --height 844` 和 `click:button[aria-label^="打开房间列表"]` 截手机上的侧栏抽屉。
- `--theme light,dark` 一次截两张，文件名自动加上 `-light`、`-dark`。`--compare` 会把多张图原尺寸并排拼起来，并加标签（默认「改前」「改后」）。
- 「改前」的图：在 main 的工作区（或改动前的提交）上照样起一个沙箱再截。
- 默认截图不带滚动条。要看滚动条加 `--scrollbars overlay` 或 `--scrollbars classic`：显示滚动条，并把 `<html data-scrollbars>` 固定成这个值，分别看 macOS 悬浮滚动条和 Windows 常驻细条两套样式（`system` 是按这台电脑的设置）。悬浮滚动条不滚动时是隐藏的，要截到它，最后加一个 `eval:` 动作把容器滚一下。
- `--hide-sandbox-badge` 可以隐藏顶部的沙箱标记。截图默认按「减少动态效果」截，画面不随时间变；要截动效的几帧加 `--motion`，再用 `--action "eval:document.getAnimations().forEach(a=>{a.pause();a.currentTime=300})"` 把动画停在某一刻。Chrome 按常见安装位置查找，也可以用 `--chrome` 或环境变量 `CHROME_PATH` 指定。
- 沙箱里不起本机 Agent，`/api/local/*` 也是关的。要看本机 Agent 相关的界面，用 `--init-script scripts/fixtures/local-agents.js` 加载测试替身：它在页面加载前拦截 fetch 和房间快照，模拟几个忙、空闲、旧版本、已停止的本机 Agent，例如 `pnpm screenshot --url {url} --init-script scripts/fixtures/local-agents.js --action settings:computer`。`--init-script` 可以重复，自己写的替身脚本也能这样加载。桌面端右下角的更新卡片（下载中、校验中、下好了、失败、等 Agent 做完）用 `scripts/fixtures/desktop-update.js`：它假装页面开在桌面客户端里，地址加 `?update=downloading`（其它状态见文件开头）、`?platform=win32`、`?live=1`（进度自己往前走）；状态栏「检查更新」的结果提示用 `?check=rate-limited|rate-limited-unknown|failed|latest`（被 GitHub 限流、限流但不知道几点、没查成、已是最新；不带 `?update=` 时没有已知的新版），点法见文件开头。左侧「故障」入口再叠加 `scripts/fixtures/incidents.js`：它给出几张故障单、一条待批准的规则提议和几条慢操作（含两条主线程卡顿），并替换掉沙箱 Server 推来的空数据。自己发的消息先显示在列表末尾的几种样子用 `scripts/fixtures/pending-messages.js`：它拦下网页发出的 `message.send`，`window.__pending.mode` 为 `hold` 时吞掉不回确认（先「发送中」，8 秒后「还没送达」），为 `reject` 时假装 Server 拒收（「没发出去：原因」），为 `delay` 时过 `__pending.delayMs` 毫秒再发（看「发送中」原地换成正式消息），默认 `deliver` 照常发；`__pending.send('正文')` 往输入框填字并点发送，地址加 `?pending=hold|reject` 设初始模式。「Agent 任务」弹窗要看调用持续更新时的样子（比如往下翻到用量时位置会不会跳），用 `scripts/fixtures/activity-churn.js`：它假装有十几个进行中的调用，默认每秒推一条 `invocation.updated`（进度变化、跑完带回用量、新调用开始），地址加 `?churn=毫秒` 改间隔，配 `--from-data` 能看到真实的用量统计。状态栏 Hive 那一项写明窗口里的 Hive 是桌面端自带的还是连上开发版的，用 `scripts/fixtures/desktop-server.js`，地址加 `?server=owned|fallback|dev|existing`。要看任务列表本身长什么样，用 `scripts/fixtures/activity-tasks.js`：默认 3 条（两条委派的子任务在执行、一条排在同一个 Agent 后面），地址加 `?tasks=many` 换成 16 条，等你回答、需要处理、别的房间里的、回执和定时触发的、限流重试的、离线没送达的都有；房间快照里的成员按这些调用改成忙、在线、离线。行尾的「停止」也能点：排队的直接取消，在跑的先「正在停止」，过 `?stopConfirm=毫秒`（默认 1200）推一条已停止，`?stopConfirm=never` 一直停在「正在停止」，方便截停止中的样子。侧栏里绑了飞书群的房间归成的「飞书」组用 `scripts/fixtures/room-groups.js`：页面加载时在沙箱里建好 14 个当成绑了飞书群的房间（一个置顶）和几个普通房间，标上未读、一个在跑和一个失败的任务，地址加 `?rooms=few` 只建 2 个，`?pins=fs-pinned,group:feishu` 设开始时的置顶顺序（`group:feishu` 是整组置顶的「飞书」组）。左侧「定时任务」入口上的计数用 `scripts/fixtures/schedules.js`：沙箱里定时任务到点不发，造不出失败、错过的，它把 `/api/schedules` 换成一组假的，地址加 `?schedules=pending`（3 个待执行，默认）、`attention`（再加 1 个已错过、1 个没能发出，入口上另标黄色的 2）、`paused`（3 个待执行，加「已暂停」一组：一个每小时的周期、一个一次性的；替身也接住面板里的暂停、恢复、取消，点了就改内存里那一条，看点了以后的样子）、`many`（120 个待执行，看 99+）、`none`。房间里的「📬 新邮件」提醒（邮件卡片）用 `scripts/fixtures/mail-notices.js`：沙箱不连邮箱，它在 build 房间的快照里塞进几条提醒（Google、GitGuardian、带附件的中文邮件、超长主题、发件人认证失败的，一次 3 封和一次 12 封，以及改版前存下的旧提醒），补上几个在线 Agent、主 Agent 设成 rd-claude，地址加 `?mail=single|many|legacy` 只放那一类；它还假装 rd@qq.com 接着，替换 `/api/mail` 的邮箱列表、已读 / 星标、整封邮件和附件下载（HTML 的、带脚本和远程图片的、伪造的（也带远程图片）、带抄送和附件的中文纯文本、超长的），改标记只改页面里的 `window.__mail`。地址再加 `&openMail=38270&openMailbox=rd@qq.com&openMailV=7` 直接打开那封的阅读视图（邮件 id 见文件里的 `views`），加 `&mailImages=off` 先关掉设置里的「自动显示邮件里的图片」。Agent 提问卡片的几种状态用 `scripts/fixtures/questions.js`：它在 build 房间的快照里塞进还在等你回答的单选题、提问的 Agent 收回了的单选题和自由回答题（「已收回：原因」）、房主停止了等待的单选题，以及对应的调用，地址加 `?q=waiting|withdrawn|stopped` 只放那一类。右下角「需要你处理」的页面内提示用 `scripts/fixtures/attention-alerts.js`：它建好几个房间，快照里放一条替 rd 转到别的房间、在等回答的活（发起方是 Agent，`onBehalfOf` 是 rd），加载后再推来几条别的房间的完成，叠出等你回答排最前的样子；地址加 `?alerts=here` 换成当前房间里刚停下来问人的，`?alerts=question` 只放那条等你回答的。完成提醒要真看到了才收起（点开只收那一条、结果在对话流里露出大半停约 1.5 秒才收）用 `scripts/fixtures/seen-dwell.js`：它建好 #web 房间，加载后推来那里三条活的「做完了」，房间快照里放进三条活的触发消息和回复、中间隔着别的讨论；`eval:__seenDwell.scrollTo(2)` 把第 2 条回复滚到中间。看过的记在沙箱 Server 的已读状态里，所以默认每次加载换一批调用 ID；地址加 `?seed=名字` 固定这批 ID，同一个 seed 再开一页就是「另一台设备」。接入向导第 1 步里没装的 CLI（「安装」、装的过程中、失败、装好、一键装不了的「去安装」）用 `scripts/fixtures/agent-setup.js`：它假装页面开在 Server 所在电脑上，OpenClaw 没装、其余都装了，替换 `/api/local/providers` 和 `/api/local/agent-clis` 的检测、安装和进度查询，不会真去装；地址加 `?cli=idle|installing|failed|installed|manual` 选状态（默认 `idle`，点「安装」确认后过 `?polls=` 次查询装好，`?then=fail` 改成失败），`?missing=openclaw,grok` 换成别的没装的 CLI，打开向导用 `--action click:.sidebar-agent-entry`。内置的 Bee（接入向导第 1 步独占第一行的 Bee 卡片：服务商、给这个 Bee 用的模型下拉和「配置」，展开后就地选服务商、填 key；设置 → Agent 运行时里的 Bee 卡片）用 `scripts/fixtures/bee-setup.js`：它同样假装页面开在 Server 所在电脑上，替换 Bee 用到的运行时检测、配置、模型列表和运行时密钥接口，保存只改页面里的 `window.__bee`、不写文件；地址加 `?bee=empty|key|models|ready|custom` 选开始时的状态（还没选服务商、选了 DeepSeek 没填 key、填了 key 没选模型、都配好了、自定义地址），`?provider=anthropic` 把这几种状态换成 Anthropic（模型表是随包锁定版本自带的真实条目，Anthropic 16 个，模型下拉里有过滤框），`?also=anthropic` 让另几家也填好 key（模型下拉里一起列出），`?node=old` 假装跑 Agent 的 Node 太旧，`?pi=missing` 假装安装包里缺了随包的 pi（向导里 Bee 照样在第一行、写明原因、不能选）。向导里用 `--action click:.sidebar-agent-entry --action wait-for:.provider-bee`（选中 Bee 加 `--action 'click:[data-provider="bee"]'`，展开配置加 `--action click:.provider-bee-toggle`，打开模型下拉加 `--action 'click:.provider-bee-model .select-trigger'`）；要和真实机器一样带上「未安装」的 OpenClaw，在它后面再叠一个 `--init-script scripts/fixtures/agent-setup.js`。设置里用 `--action settings:runtimes --action wait-for:.runtime-config`（`?bee=ready` 时 Bee 卡片不自动展开，先 `--action 'click:[aria-label="Bee"] .agent-cli-buttons button'`）。「配置」里的 MCP 分页（Bee 的 `mcp.json`）默认 5 个服务，点「检查连接」过 1.2 秒回结果：连上的（带工具数）、要登录的、连不上的（带原因）、停用的；地址加 `?mcp=errors` 再加一个叫 `hive` 的（「不会加载」）和一条认不了的写法，`?mcp=none` 一个都没有。切到 MCP 分页用 `--action 'click:.runtime-config-tabs button:nth-child(3)' --action wait-for:.runtime-mcp-list`，再 `--action "eval:[...document.querySelectorAll('.runtime-config button')].find(b=>b.textContent.includes('检查连接')).click()" --action wait-for:.runtime-mcp-status` 看检查后的样子。 对话流里执行中的过程卡用 `scripts/fixtures/thinking-card.js`：它在 build 房间里放两个执行中的调用并推来执行过程，rd-claude4 跑了 51 分钟、十几步（长命令、思考、中途的话），最后一条命令 12 秒前已经结束，停在两步之间（标题「思考中」、时间线底下一行思考中）；rd-claude2 正在跑一条命令。地址加 `?idle=running` 让 rd-claude4 最后那条命令还在跑，`?idle=thinking` 换成正在思考。对话流在 shadow DOM 里，`click:` 找不到卡片上的按钮，切显示档位用 `--action "eval:__thinkingCard.view('full')"`（`line`、`recent`、`full`）。 成员栏名字旁的计时和标签挤在一行时谁让位用 `scripts/fixtures/member-badges.js`：它在房间快照里补上几个 Agent 和正在跑的调用：跑了 2 时 48 分的旧版本、长名字带三个标签、只有旧版本、只有计时、都没有，以及长名字只有计时的，配 `--action side:members --action wait-for:.member-elapsed`，窄屏加 `--touch --width 390 --height 844 --action 'click:button[aria-label="打开成员列表"]'`。 成员第二行的上下文和缓存用 `scripts/fixtures/member-context.js`：它在房间快照里补上几个 Agent，缓存还剩 46 分、只剩 1 分、过期 12 分、过期很久、没报有效期的都有，也有快到压缩阈值和模型比阈值小的，看缓存过期后只剩上下文、不变橙；配 `--action side:members --action wait-for:.member-context`。 桌面客户端里别人服务器上的房间并进「房间列表」的样子用 `scripts/fixtures/remote-servers.js`：它假装桌面端打开过两个别人的服务器（一个窗口开着，3 个房间：有未读、有人 @ 你、等你处理的和正开着的；一个关着，2 个房间，显示 5 分钟前的数，标签带小时钟）并带着两份「带到别处的 Agent」（一份只带了 Agent，留在最下面的组里；一份在只带了 Agent 的服务器上）；你进得去的房间和沙箱里本机的房间按最近活跃排在一起，名字右边带对方 Hive 的标签。地址加 `?servers=many`（20 个长名字的房间和一个很长的服务器名，看滚动和省略号）、`old`（对方是旧版本网页、没报最近活跃时间，排在本机房间后面）、`collapsed`（最下面第一个服务器默认折叠）、`narrow=1`（侧栏拉到 260px）、`none`（浏览器里，整块不出）。右键某一行（`--action "eval:…dispatchEvent(new MouseEvent('contextmenu', …))"`）看菜单里的「在新窗口打开」「忘掉这个服务器…」和确认弹窗（替身没有 `show`，点房间走的是老版本桌面端开单独窗口的样子；放在主窗口右边的样子看桌面端冒烟测试 `remote-rooms.smoke.ts` 的截图）。 房主用命令从别的电脑接进来的 Agent 离线时（成员行的悬停提示、设置里的说明）用 `scripts/fixtures/joined-agents-offline.js`，叠在 `local-agents.js` 后面，点法见文件开头。

**一次跑完**：在 `--` 后面写要执行的命令，Server 就绪后运行它。命令里的 `{url}` 会换成沙箱地址，环境变量 `SANDBOX_URL` 也会带上；命令结束后沙箱自动关闭，退出码和命令一致：

```bash
pnpm preview:sandbox --from-data ~/.superhive -- \
  pnpm screenshot --url {url} --room build --action artifacts --theme light,dark --out output/artifacts.png
```

**3. 交付结果和必要截图**

正文写清结果、验证情况和遗留问题，包括用的是空库还是副本、截了哪些画面、哪些没截到（比如窄屏、需要真实 IM 的界面）。默认只附用户需要的成果和必要的界面截图。按下方「UI 交互自查清单」选取对应截图，直接随回复发出，方便在房间里预览。

内部验证包、测试 JSON 和日志留在本地供复核，不主动发到房间，超限也不自行拆包补发。用户明确要求或压缩包本身就是交付物时，可以按权限和限额交付 ZIP、源码包等。Bridge 只能发布工作目录内的文件，附件会上传到 Hive 留存。

- 截图和录屏放在任务目录根下的 `output/`（已被 Git 忽略），不要提交，也不要另建 `artifacts/`、`tmp-shots/` 等截图目录。`output/` 只放图片和录屏（`png`、`jpg`、`jpeg`、`webp`、`gif`、`mp4`、`webm`），合入后会随任务目录一起清理。
- 内部验证包、测试 JSON、沙箱日志、调研草稿和临时脚本等放在系统临时目录（`mktemp -d`）。这些文件留在 `output/` 或任务目录别处都会挡住自动清理。只有工作目录写权限时，在权限范围内暂存，复核后清理自己生成的临时文件。

沙箱里看不到这些：IM 收发、Agent 实际执行、定时任务触发，以及任务目录的建、删和清理。要验证这些，得用测试，或者在真实环境里经房主同意后再试。

飞书卡片里发送者的头像是预先画好的 PNG（`apps/server/src/im/avatar-images.ts`，和网页上的 Provider 图标同一套）。改了 `apps/web/src/provider-logos.tsx` 或加了新厂商后，跑 `pnpm --filter @superhive/server im:avatars` 重新生成（用上面的无头 Chrome 截图脚本，一张 100×100）；Server 发卡片前按连接把用到的头像传一次飞书、记下 img_key，传不上去就不放头像。

### 组件规范（按钮、输入框、下拉、勾选、悬停提示、折叠块）

网页里的按钮、文字输入、下拉、复选框、单选、悬停提示、折叠块一律用 `apps/web/src` 里的统一组件，不写原生 `<button>`、`<select>`、`<input>`（文字类、复选框、单选）、`<textarea>`、`<details>` / `<summary>`，原生元素上也不写 `title`，也不在各自的样式表里另画一套。eslint 会直接报错（`no-restricted-syntax`，报错信息写了该用哪个；每个统一组件的文件只放过它自己负责的那一种原生元素），`form-controls.test.ts` 和 `button-usage.test.ts` 会拦住别的样式表改控件外观，`native-title.test.ts` 还会查 `{...(pinned ? { title } : {})}` 这种 eslint 和类型都看不出来的展开写法。浏览器自带的 `alert` / `confirm` / `prompt` 也由 eslint 禁掉（`no-alert` 等），改用下面「二次确认用哪个」里的组件。

| 场景                                                       | 用哪个                                       | 说明                                                                                                                                                                                                                                                                                     |
| ---------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 操作按钮                                                   | `Button`（`button.tsx`）                     | `variant`：primary 一个区域最多一个、放最右；secondary 默认；ghost 卡片和工具条里的轻操作；danger 只给最后一步的删除；link 行内文字链接                                                                                                                                                  |
| 纯图标按钮                                                 | `IconButton`                                 | 必须有 `label`（读屏名称，也是悬停提示），不用再包 `Tooltip`                                                                                                                                                                                                                             |
| 列表行、卡片、菜单项、遮罩、分段、标签页这类可点区域       | `Pressable`（`pressable.tsx`）               | 没有外观的原生 `<button>`：自带 `type="button"`（要提交表单写 `type="submit"`）、`base.css` 的键盘位置标记、ref 转发，外观由各自的 class 画；新的 class 要写进 `button-usage.test.ts` 的 `RAW_BUTTON_CLASSES` 并说明为什么不是按钮，能用 `Button` 的不用它                               |
| 单行文字输入                                               | `Input`（`input.tsx`）                       | `type`：text / password / search / url / email / number / tel；`invalid` 标红；`prefix` / `suffix` 放图标、单位；受控的搜索框给 `onClear`；只填数字的框加 `numeric`：价格、时长用 `"tabular"`（等宽数字），配对码、验证码用 `"code"`（再拉开字距）                                       |
| 多行文字输入                                               | `TextArea`                                   | 和 `Input` 同一个方框；`monospace` 只给 JSON、命令、文件内容；跟着内容自己长高的加 `resize="none"`（不能拖右下角）                                                                                                                                                                       |
| 显示一个不能直接改的值（打码的 key、接口地址、生成的链接） | `ReadonlyValue`                              | 和输入框同一个方框、同一种字体；不要用 `<code>`（等宽字），也不要用没有边框的裸文字                                                                                                                                                                                                      |
| 选一项                                                     | `Select`（`select.tsx`）                     | 超过 8 项自动带过滤框；能用列表外的值（模型 id）才加 `allowCustom`，服务商、负责人、状态这类只能选的不加；当前值不在列表里时照原样显示、字标淡；不套在 `<label>` 里（点标签文字会直接打开它），写成 `<div role="group" aria-labelledby>` + `<span id>`，下拉也给同一个 `aria-labelledby` |
| 搜索结果的筛选条（按房间、成员筛）                         | `Select appearance="chip"`                   | 只给筛选条用的小胶囊，表单里一律用默认的方框                                                                                                                                                                                                                                             |
| 「控件 + 按钮」在同一行                                    | `ControlRow`（`control-row.tsx`）            | `[输入框或下拉][按钮][按钮]` 一样高；按钮不写 `size`，跟着行走；放不下时按钮整组换到下一行                                                                                                                                                                                               |
| 命令面板标题栏的搜索、消息输入区                           | `Input` / `TextArea` 加 `appearance="plain"` | 输入框本身就是整块区域，外观由那块区域画；别的地方不用                                                                                                                                                                                                                                   |
| 勾选（多选、开关某个选项）                                 | `Checkbox`（`checkbox.tsx`）                 | 16px 方框，和输入框同一套边框、悬停、禁用，勾上填强调色；文字写在外面包的 `<label>` 里，没有可见文字时给 `aria-label`                                                                                                                                                                    |
| 几个里选一个、选项少且要一眼看全                           | `Radio`                                      | 同一个 `name` 一组；选项多或放不下时用 `Select`                                                                                                                                                                                                                                          |
| 悬停说明（图标按钮是干什么的、为什么不能点、完整时间）     | `Tooltip`（`tooltip.tsx`）                   | 跟着主题、停 450ms 出；不用原生 `title`（系统黄框、要停一会儿才出）。被截断的文件名、标题、路径加 `overflowOnly`，真被省略号截掉了才出全文；元素原来的鼠标、焦点、键盘事件照常先调用。`iframe` 的 `title` 是给读屏的框架名，照写                                                         |
| 点一下展开、收起的一块（高级设置、技术细节、完整输出）     | `Disclosure`（`disclosure.tsx`）             | 还是原生 `<details>`，`open`、`onToggle` 照常用；浏览器自带的黑三角统一换成跟着文字颜色的小箭头，那一行自己画了展开标记的加 `chevron={false}`                                                                                                                                            |
| 滑块、文件选择                                             | 原生 `<input type="range">` / `type="file"`  | 不归上面管                                                                                                                                                                                                                                                                               |

**按钮和悬停提示**：操作按钮用 `Button` / `IconButton`，外观由所在组件画的可点区域用 `Pressable`，悬停说明用 `Tooltip`。拿不到焦点的元素（时间、徽标、表格单元格）包 `Tooltip` 后说明写进 `aria-description`，旁边不多放元素；外层整行和里面的按钮都有提示时，鼠标移进按钮就只出按钮的，外层不先闪一下。测试里读悬停提示用 `test-hover.ts` 的 `hoverTooltip`，不要读 `title` 属性。

**尺寸**：按钮、输入框、下拉共用三档，一一对应。

- **md 32px**：默认。弹窗、设置、面板里的表单都用它。
- **sm 28px**：只给密集的行，比如列表行、卡片角上、工具条、筛选条。旁边是 32px 的输入框或下拉时，按钮不能用 sm。
- **lg 40px**：只给登录、加入这类整页表单。
- **同一行的控件必须同高**：放进 `ControlRow`，或者整行写同一个 `size`。

**样式表**：别的样式表里只能改控件的位置，比如 `width`、`flex`、`margin`、`grid`。边框、底色、高度、内边距、字号、圆角、焦点样式一律不改。个别地方要压矮，改 `--control-height` / `--btn-height`，不要另写一套外观。

### UI 交互自查清单（交 review 前逐条过，review 方逐条核）

改了弹层、下拉、菜单、列表、面板的，交付里要逐条写「过」或「不涉及」，并附对应截图；少一条 review 就退回。

1. **能关上**：点外面、按 Esc、再点一次触发按钮、选中一项（包括当前项），都能关上，关上后焦点回到触发按钮。
2. **不跟着乱滚**：展开或聚焦时，只有列表自己滚动，弹层和页面不跟着滚。上面的标题、开关一直看得见，弹层高度贴合内容，不留空白。
3. **数据多的时候**：按真实规模造数据截图，例如 16 个 Agent（里面有忙的和离线的）、很长的名字和说明、空列表。超过 8 项的选择列表要有过滤。
4. **状态看得清**：在线、忙、离线、出错、空状态都有可见的区别，不能只靠颜色。不能用的项要变灰，鼠标移上去说明原因。鼠标点击、触屏、按键和弹层回焦时，控件和整块区域都不要套焦点框。键盘导航用 `base.css` 的底部短线，文字输入保留光标和边框变化，系统强制配色时保留系统色轮廓。别给容器加 `tabindex="0"` 或另写聚焦描边、光晕。
5. **文字少**：一行能说清的不写成一段，解释放进悬停提示。不要把多种信息拼成一串文字。
6. **两种主题、窄屏**：浅色和深色都要截，深色下的进度条、边框、底色要看得见；280px 宽的侧栏不能挤成一团。
7. **只改要求的地方**：`git diff main --stat` 里不能出现需求以外的界面文件。需求指的是哪一块不确定时，先拿截图问清楚再动手。
8. **用统一组件**：按钮、可点区域、输入框、下拉、复选框、单选、悬停提示、折叠块都用上面「组件规范」里的组件，没有手写原生控件、原生 `title`、浏览器自带的折叠三角和控件样式，也没有 `alert` / `confirm` / `prompt`；同一行的控件一样高，32px 的输入框旁边没有 28px 的小按钮。

### 二次确认用哪个

不要用浏览器原生的 `window.confirm` / `alert` / `prompt`：不跟主题，桌面端标题栏还会显示网址。eslint 会直接报错（`no-alert`、`no-restricted-globals`、`no-restricted-properties`）。桌面端主进程同样不直接弹 `dialog.showMessageBox`：要问人时用 `pagePrompts.ask` 交给网页弹（见 `apps/desktop/README.md`「不弹系统对话框」），网页里弹不出来时才退回系统对话框。

- **就地气泡 `ConfirmPopover`**（`confirm-popover.tsx`）：只影响眼前这一个控件、点错了也好改回来的，比如切换设置、写入配置。气泡贴着按钮弹出，不挡别的内容。
- **确认弹窗 `confirmAction`**（`confirm-dialog.tsx`）：收不回、或影响别人和整个房间的，比如删除、撤销、断开、中断正在执行的任务。`await confirmAction({ title, message, confirmLabel, danger })` 拿到 `true` / `false`；标题一句话说要做什么，`message` 一两行说后果，按钮写具体动作，不写「确定」；收不回的加 `danger`，焦点默认停在「取消」上。

## CLI 参数

```text
hive start              后台启动 Hive Server 和 Web UI
hive open               带着本机房主凭证在浏览器打开正在运行的 Hive
hive stop               停止当前用户启动的服务
hive restart            重启并沿用原来的启动配置
hive autostart on|off|status  登录后自动启动 Hive Server
hive telemetry status|on|off|preview|reset  查看、开关匿名使用统计，预览要发送的数据
hive join               加入 Hive（默认 provider 为 codex）
hive mcp list           列出 Agent 会加载的本机 MCP 及开局 token 估算
hive mcp check          从标准输入读一个 MCP 配置，测能不能用（能用 / 需要登录 / 连不上 / 起不来）
hive mcp signin         问某个 CLI：要在浏览器登录的远程 MCP 登录了没有（只读，不登录）
hive mcp status         把内置的 Bee 的 mcp.json 里每个服务连一遍（连上几个工具 / 要登录 / 连不上 / 停用）
hive skill install|status|uninstall  把 SKILL.md 装进本机 Agent 的全局 skills 目录 / 查看版本 / 移除
hive skill search <词>  在 skills.sh 上搜别人分享的 skill（--owner 限定 GitHub 用户、--json 输出 JSON；安装在网页里做）
hive --skill            打印随包发布的 SKILL.md
hive --version
```

`hive start` / `hive restart`：

```text
--host ADDRESS     监听地址（默认 0.0.0.0）
--port PORT        监听端口（默认 8787）
--data-dir PATH    数据、PID 和日志目录（默认 ~/.superhive）
--public-url URL   对外访问地址；反向代理或多网卡时使用。也能在设置 → 设备里填（不用重启），带了这个参数时以它为准
--token TOKEN      固定 Join Token；默认首次启动时自动生成
--no-local-agents  关闭网页上的「在本机启动 Agent」（restart 可用 --local-agents 重新开启）
--foreground       在前台运行，不启动后台进程
--no-open          启动后不自动打开浏览器（restart 默认不打开，--open 打开）
```

和桌面端一起用同一份数据目录时：

- **谁先起谁的 Server**：`hive start` 和桌面端起 Server 之前都要先拿 `<数据目录>/start.lock`。这个文件用 O_EXCL 创建，里面写 pid、时间和是谁。两边同时启动时，后到的一方会等前一个起好，再按 `server.json` 连上它。写锁的进程不在了，或者锁超过 60 秒还没放开，就算失效，可以直接接管。锁的代码 `packages/superhive/src/start-lock.ts` 和 `apps/desktop/src/start-lock.ts` 是一模一样的两份，改的时候要一起改，桌面端的单测会核对。
- **兜底**：Server 在打开 `hive.sqlite` 之前，会对 `<数据目录>/server.lock`（一个空的 SQLite 库）开一个 EXCLUSIVE 事务，一直拿到进程退出。锁由操作系统管，进程被强杀也会放开。同一份数据目录上已经有 Server 在跑时，第二个最多等 10 秒，然后退出（`apps/server/src/server-lock.ts`）。这一层是为旧版启动程序、手动直接跑 Server 准备的。另外在 Mac 上，一个 Server 听 `127.0.0.1`、另一个听 `0.0.0.0` 时能绑上同一个端口，单靠端口拦不住。
- **有副作用的启动放在绑端口之后**：拉起或接管本机 Agent、连 IM、补发续接和到点的定时任务、防睡眠、使用统计，都要等 `app.listen` 成功才做（`startAfterListen`）。绑不上端口退出的 Server 什么都还没动过。绑上之后、启动做完之前，`/health` 回 `503 {"status":"starting"}`，其它请求先等着。
- **`server.json` 只删自己的**：两边清理过期记录时，只删 `instanceId` 和自己对得上的那份。进程还在、刚起不到一分钟、还没通过健康检查的，当成正在启动，最多等 15 秒。
- **`hive restart` / `hive update` 换掉桌面端起的 Server**：`hive restart` 在停旧 Server 之前就拿到启动锁。桌面端看到自己的 Server 退了，会先等接替的 Server，等到同一份数据上健康的 Hive 就自动连回去（端口不变时网页会自己重连）。没人拿锁时等 15 秒，有人拿锁时等到锁失效为止。都没等到才盖出错页：正常退出写「本机 Hive 已停止 · 被别的程序停掉了（比如终端里运行了 hive stop）」，崩溃写退出码。桌面端连着别人起的 Hive 时，每 2 秒看一次它的进程还在不在，处理方式相同。

`hive join`：

```text
--server URL           Hive HTTP 地址
--room NAME            只加入指定房间；省略时加入所有未归档房间，并自动跟随新建与归档
--name NAME            唯一 Agent 名称
--token TOKEN          网页显示的 join token（也可用环境变量 HIVE_AGENT_TOKEN）
--provider NAME        codex、claude、copilot、opencode、omp、openclaw、gemini、agy、grok、
                       qoder、qodercn、kimi、dsh、qwen、codebuddy、mcode、hermes、kiro、picli、bee 或 echo
--access MODE          read-only、workspace 或 full
--persona TEXT         注入 Agent instructions 的角色说明
--cwd PATH             workspace/full 的工作目录（read-only 默认使用该 Agent 专属的空目录）
--allow-root PATH      允许跟随房间工作区切换到的目录（可重复）；默认只有 --cwd 及其上一级
--trust-room-workspace 房间工作区一律跟随（本机 Hive Server 拉起的 Agent 使用）
--state-dir PATH       本机状态目录（默认 ~/.superhive/agents）
--model NAME           Provider 使用的可选模型（OpenCode 为 provider/model 格式）
--codex PATH / --claude PATH / --copilot PATH / --openclaw PATH / --opencode PATH / --omp PATH
--gemini PATH / --agy PATH / --grok PATH / --qoder PATH / --qodercn PATH / --kimi PATH / --dsh PATH
--qwen PATH / --codebuddy PATH / --mcode PATH / --hermes PATH / --kiro PATH
                       各 Provider CLI 的命令
--codex-transport MODE auto 或 app-server（两者相同）；旧的 mcp 已移除：Codex 0.154 起没有
                       mcp-server 子命令，Hive 要求 Codex ≥ 0.105.0
--openclaw-local       强制 OpenClaw 使用 embedded agent，不连接 Gateway
--openclaw-agent ID    OpenClaw 中已配置的 Agent ID
--openclaw-configure-mcp  将当前 Hive MCP 身份保存到 OpenClaw 配置
--agent-settings FILE  Agent 设置文件（{"mcpDisabled": [...]}），每一轮重新读取
```

各命令的权威说明以 `hive <命令> --help` 为准。

## 配置环境变量

```text
HIVE_HOST              监听地址，默认 0.0.0.0
HIVE_PORT              端口，默认 8787
HIVE_DATABASE          SQLite 路径
HIVE_TOKEN             固定 join token；未设置时生成并持久化
HIVE_PUBLIC_URL        对外访问地址，例如 https://hive.example.com；设了以它为准，设置里只读。没设时用设置 → 设备里填的（存在数据目录的 public-url.json）
HIVE_PUBLIC_URL_MANAGED 桌面端用：设为 1 时对外访问地址由启动它的程序管，Server 不读写 public-url.json
HIVE_AGENT_COMMAND     页面生成的 Agent 命令前缀
HIVE_LOCAL_AGENTS      设为 0 关闭网页上的「在本机启动」
HIVE_IM_WECHAT         设为 0 整体不加载个人微信通道
HIVE_MAIL              设为 0 关闭邮箱连接器（QQ 邮箱、网易邮箱、Gmail）
HIVE_WORKTREE_DEPS     设为 0 不再给新任务目录自动准备依赖
HIVE_SANDBOX           设为 1 进入沙箱预览：不连 IM、不起本机 Agent、不跑定时任务、不建删任务目录（见「UI 验证」）
HIVE_SLOW_OP_MS        锁、git、重查询超过多少毫秒记为慢操作，默认 3000
HIVE_SLOW_REQUEST_MS   HTTP 请求和 MCP 工具超过多少毫秒记为慢操作，默认 5000
HIVE_SLOW_OP_HISTORY   内存里保留最近多少条慢操作，默认 200
HIVE_SLOW_ALERT_MS     慢操作合计超过多少毫秒时在本机房主页面弹提示，默认 15000
HIVE_SLOW_LOCK_ALERT_MS  等锁超过多少毫秒时弹提示，默认 10000
HIVE_SLOW_STALL_MS     Server 主线程被占住超过多少毫秒记一条「卡顿」，默认 500
HIVE_SLOW_STALL_ALERT_MS  卡顿合计超过多少毫秒时弹提示，默认 5000
HIVE_ROOM_ATTACHMENT_QUOTA_MB     每个房间的附件总量，默认 1024
HIVE_PENDING_ATTACHMENT_QUOTA_MB  每个上传者已上传未发出的附件总量，默认 200
HIVE_NO_OPEN           设置后 hive start 不打开浏览器（BROWSER=none、CI 同样）
HIVE_AGENT_TOKEN       hive join 的 token（代替 --token，不出现在进程参数里）
HIVE_CLAUDE_KEEPALIVE_MS  Claude Code 进程一轮结束后保留多久给下一轮复用（毫秒，默认 600000；0 = 每轮新起进程）
NO_UPDATE_NOTIFIER=1   关闭新版本提示
SUPERHIVE_TELEMETRY=0  关闭匿名使用统计（DO_NOT_TRACK=1、CI、沙箱、测试环境同样一律不记），见文档站「使用统计」
SUPERHIVE_TELEMETRY_URL  使用统计的上报地址：Umami 的根地址（http/https，发到它的 /api/batch）。npm 安装和桌面版默认发到项目自部署的 https://60.205.92.58；源码运行（pnpm dev、自己 build 的、没打包的桌面端）默认不发，设了它才发。冒烟测试跑 npm 包或桌面端安装包时设 SUPERHIVE_TELEMETRY=0（web-update 冒烟和桌面端 Playwright 已设）
SUPERHIVE_TELEMETRY_SITE  Umami 的 websiteId（UUID），默认是内置的 SuperHive 站点
SUPERHIVE_TELEMETRY_DIR  使用统计的安装 ID、开关和待发队列放哪，默认 ~/.superhive/telemetry
```

## MCP 和 HTTP API

Hive Server 在 `/mcp` 提供 Streamable HTTP MCP，内置 Bridge 会为 Codex、Claude Code、Copilot、OpenCode 和 omp 配置连接；OpenClaw 可使用 `--openclaw-configure-mcp` 保存配置。MCP 调用需要 Bearer token，并且 `X-Hive-Room` / `X-Hive-Agent-Name` 对应一个已经在线的 Agent 身份，所以只能经 Bridge 使用。

内置工具：

- `hive_room_read`：读取公共消息。列表模式下长正文只给 4000 字符预览，并标明原始长度和是否截断。按 `messageId` / `offset` 分段补读全文，每次最多 8000 字符，按返回的 `nextOffset` 读到结束。按 ID 补读提问时，若提问所在回合已结束、调用仍关联这条提问，可用返回的可选字段 `replyMessageId` 补读同一轮的答复。调研卡片指向先发出的分析，回答后仍可回读。旧卡片仍可指向提问后发出的答复。合并处理多条触发消息时，若提问和答复分别挂在不同消息下，只有同一会话中的两条调用都确认这份答复，才提供引用。已收回的提问或已撤回的答复不提供该引用。
- `hive_members_list`：列出人类、Agent 和在线 / 忙闲状态。
- `hive_identity_set`：设或清掉 Agent 在这个房间的身份（`persona`，擅长什么、负责什么，最多 200 字）。`agent` 省略时改自己，随时可以；改别的 Agent 走 `ownerTask`（只认房主本人发起的任务，替房主转来的也算）。存在 `participants.identity`（另记 `identity_by` / `identity_at`），`mapParticipant` 有它就替代接入时报的 `persona` 并带上 `personaEdited`，Agent 重连时 `upsertParticipant` 只写 `persona` 不动它。改完广播 `presence.changed`；被改的 Agent 的 Bridge 每轮取成员列表时按自己那条重拼规则里的「你的角色描述」（规则摘要变了，下一轮发完整上下文）。网页房主走 `PUT /api/rooms/:roomId/participants/:id/identity`。身份存成一行：请求里带换行、连续空白的压成一个空格（网页弹窗里也这么做），不会分行写进提示词。
- `hive_todo_list` / `hive_todo_add` / `hive_todo_update`：当前房间的待办清单；列表支持 `completed` 筛选及 `offset` / `limit` 分页（默认 50、最多 100），更新用 `todoId`，`completed: true` 标记完成。负责人使用成员 ID；访客 Agent 可读但不能写。
- `hive_message_send`：以当前 Agent 身份发送消息。`progress=true` 发中途进度：必须挂在自己正在执行的调用下，人发起的任务最多 3 条（hive_room_post 替房主转过去的那条也算，按 room_relays 认）、Agent 之间委派的 1 条（按这一轮执行计数），不推进调用、不派发 @（@ 到 Agent 直接拒绝）、不占连续轮数。正文里带 `<hive-attachments>` 附件标记的整条拦下、不发出（标记只在 Bridge 代发的最终回复末尾生效），错误里提示去掉标记或改为在最终回复里声明。
- `hive_invoke`：把子任务委派给另一个 Agent，返回子任务调用 ID。子任务结束（完成、失败、停止或结果未知）后，服务端会自动代被委派方给委派方发一条「子任务回执」并唤醒它，不需要轮询，也不依赖对方记得回头 @。回执只发一次，服务重启后会补发；预算照常计算。不能委派给自己或仍在等待自己结果的上游。
- `hive_wait`：短时等待一个子任务结束，默认 20 秒、最多 30 秒。拿到结果后不再单独回执；窗口用完只表示还没结束，不算失败；子任务被预算拦下时立即返回，需要人确认。
- `hive_ask_human`：先核对同一任务的最新指令和有效授权。首次调用省略 `reviewedQueueVersion`。若本轮触发后，同一会话当前话题中派给该 Agent 的人类消息还在排队，服务端返回 `asked: false`、`queueVersion` 和最近 20 条 `queuedMessages` 的预览。按提示用 `hive_room_read` 补读，只有仍需人决定时才把这次的 `queueVersion` 填入 `reviewedQueueVersion` 再问。排队消息或执行轮次变化时重新核对。排队已空时省略该字段。登记过的同一问题重试时沿用原登记，不再核对。核对不推进收件箱游标、不消费任务、不授予权限。已发卡的 `clientMessageId` 重试仍走原卡校验。只有 `asked: true` 才表示已发卡，当前调用转为「等你回答」，不会被超时判为卡住。默认立即提问，用于执行中缺少必要信息或授权的情况。调研或方案比较已完成、只等人决定是否实施时，传 `afterReply: true` 登记一次提问，返回 `asked: false`、`deferred: true`，然后直接输出完整分析作为最终回复，附件仍由 Bridge 随回复上传。登记前同样先核对排队消息。服务端先发正文，再发提问卡并提醒人作答。只带附件的最终回复也算交付。登记后不能再用 `hive_message_send` 发普通消息（进度除外），服务端会拒绝并说明，好让分析和提问卡挨在一起。任务正常结束时登记的提问还没发出（旧 Bridge 的回复不带交付校验、分析只用进度发过、最后静默），服务端直接补发提问卡，转为「等你回答」，有答复就关联到那条，不受每分钟发言上限限制。任务失败、被停止、触发消息已撤回、提问已收回的不补。登记后才到的补充不拦这张卡，Agent 处理那条补充时用 `hive_question_withdraw` 收回已不需要的提问。可传 `options`（2–10 个，服务端编为 A、B、C…）和 `multiple`；点选由服务端按保存的题目校验，生成带选项原文的完整答案，同一提问只续接一次。在 IM 中，只有没引用消息时才尝试匹配最近的待答提问。引用已结束或已删除的提问、群换绑前的旧卡或旧说明作答时，系统提示回复未提交，其他提问仍可回答。委派来的子任务提问时，结果回执会跟到回答后的那次调用上。点选回答的 `answer` 带 `questionMessageId` 和 `questionSeq`；Bridge 组 prompt 时，回答（点选或手打回复提问）指向的提问不在本轮上下文里，就按 seq+id（旧消息没有 seq 时按 id）补拉，校验同房间、序号一致、未撤回后在触发消息下加一行 `[回答提问]`，附约 600 字提问摘录（已在上下文里时只给序号指引）。发卡时服务端在调用上记下 `questionMessageId` 和 `questionSeq`，网页「等你回答」的各个入口（底部卡片、进展、任务面板、提醒）据此直接定位提问，没载入时连续补拉提问，调研卡片一并补拉前面的分析；旧调用没有这两项，退回在已载入消息里按父消息找。
- `hive_question_withdraw`：提问的 Agent 收回自己提过、已经不用回答的问题（`questionMessageId` + 一句 `reason`）。已登记的调研问题在发卡前也可用返回的 `questionMessageId` 取消，取消后照常交付答复。已发出的卡片只能收回自己发的、还在等回答的提问，权限申请和代发邮件的批准不能收；在别的任务里也能调。服务端在提问消息的元数据里记 `withdrawn: { reason, at }`（protocol 和 `hive-protocol.ts` 都有这个字段），广播 `message.updated`（网页只覆盖已载入的消息），不发新消息、不唤醒任何 Agent。等着的调用：这一轮已经结束的落定为 `completed`（detail「X 收回了提问：原因」，不能重试，免得把原来的事再做一遍；委派来的子任务照常给委派方回执）；同一轮还没跑完的回到 `running`；同一次调用里还有别的提问在等，就接着等，`questionMessageId` 指到还在等的最新一条。收回后点选（`QUESTION_WITHDRAWN`）和人回复这条提问（`replyToMessageId`）都被拒，报错说清是谁收回的、为什么。IM：推出去的提问卡片（私聊和群里）就地改成「已收回」并去掉按钮，迟到的按钮回调回一句已收回；引用这张卡片作答、或没引用只回了它的选项字母（微信这类改不了卡片的渠道），都回一句已收回，不发进房间。房主停止等待的提问，卡片同样就地改成「已停止」。Bridge 给 Agent 的上下文里，收回的提问下面标一行 `[已收回]`。
- `hive_attachment_read`：读取本房间已发出消息里的附件。文本按字节分段（`offset` / `nextOffset`，不切断多字节字符），PNG/JPEG/GIF/WebP（不超过 3.75 MB）以 MCP 图片内容返回，其它二进制只返回元数据。未发出、已撤回或其他房间的附件一律读不到。和 `hive_room_read`、`hive_members_list`、`hive_board_read` 一样标为只读工具，Claude Code 只读档（plan 模式）也能调用。
- `hive_board_read` / `hive_board_update`：读取和更新房间当前协作白板（按 `key` 推进同一事项，60 秒内完全相同的重复发布会被忽略；更新归档事项会恢复它）。服务端把登记时 Agent 正在处理的消息记成条目的 `messageId` / `messageSeq`（网页「进展」点击跳转用）；任务目录扫描发现条目分支已合入时转成里程碑并写 `mergedAt`；里程碑 3 天未更新自动归档。不按数量自动删除，历史不进入 Agent 摘要。
- `hive_schedule_create` / `hive_schedule_list` / `hive_schedule_cancel`：一次性定时任务。到点服务端以发起人名义发「⏰ 定时任务」消息唤醒登记者；每个房间最多 20 个待执行（暂停中的也算）；Server 不在线、晚于 10 分钟才轮到的标为已错过。网页面板里还能暂停、恢复（`POST /api/schedules/:id/pause|resume`，WebSocket 事件 `schedule.pause` / `schedule.resume`）：暂停后到点不发、周期不往前走；恢复时周期任务从恢复时刻按间隔排到下一个点、结束时间不变，一次性任务按原时间、过了就不恢复（`SCHEDULE_TIME_PASSED`），周期的结束时间过了也不恢复（`SCHEDULE_SERIES_ENDED`）。Agent 的 MCP 工具暂时只有取消。
- `hive_room_create`：替房主新建房间（可带已存在的工作区目录），本机 Agent 会自动加入。只在房主本人发起的任务里可用。建房间时把发起的房主加成新房间的离线成员（和飞书群自动建房一样），飞书 / 微信的「切换房间」里直接列得出、推得到；`POST /api/rooms` 带了 `createdBy` 时同样。IM 连接每次连上时还会把房主在所有没归档的房间里补成离线成员（旧版本里 Agent 建的、房主没进过的房间；名字在那个房间里是访客或 Agent 的不补）。
- `hive_room_post`：替房主到另一个房间（填房间 ID 或显示名称都行：先按 ID 精确匹配，再按名称找，同名或找不到时报错并列出候选房间）以自己的名义发消息、@ 接活的 Agent，开新的传递链并注明来源；刚建的房间会等被 @ 的 Agent 上线（最多 20 秒）。只在房主本人发起的任务里可用。转发时服务端在 `room_relays` 记下替哪位房主（目标房间里的同一个成员，还没进过就加成离线成员）、从哪个房间哪条触发消息哪一轮调用转来；目标房间里以这条为根的任务也算房主本人发起（`ownerTask` 按记下的房主放行：发群、邮件、任务线；定时任务按房主登记，到点那条也带上转来的记录；下游 `hive_invoke` 照样继承），但只放一跳，这种任务里 `hive_room_post`、`hive_room_create` 照样拒绝（`RELAY_LIMIT`），不会跨房间来回转个没完。
- `hive_incident_report`：被派修故障单的 Agent 回报结果（见「故障单」）。`fixed` 要带提交号和症状、原因、修法，`failed` 要写原因；不是派给自己的单不能回报。访客带入的 Agent 没有这个工具。
- `hive_rule_propose`：提议加一条协作规则。房主在网页上批准后接在 `/agent.md` 后面，Agent 重启后生效。访客带入的 Agent 没有这个工具。

除 `hive_room_read` 外，每个工具结果末尾都会附带「你处理期间房间里的新消息」（不含自己发的），让长任务中途也能看到别人的补充。

主要 HTTP 端点：

```text
GET  /                         Web UI
GET  /health                   存活检查（带 pid、instanceId）
GET  /api/meta                 Server、房间、Token 和接入命令（Token 只给本机房主）
GET  /agent.md                 Agent 行为与安全规则
GET  /api/rooms
POST /api/rooms
PATCH /api/rooms/:room          改名、归档、工作区、主 Agent（leadMode: "auto" 改回自动）
GET  /api/rooms/:room/messages?afterSeq=&limit=   往后补拉；messageId= 从这条起往后；beforeSeq= 往前翻页（对话流往上翻），三种游标只能给一种，响应带 firstSeq
GET  /api/rooms/:room/participants
GET  /api/rooms/:room/invocations   @ 调用记录与状态
GET  /api/rooms/:room/whiteboard    协作白板
GET  /api/rooms/:room/todos         待办列表
POST /api/rooms/:room/todos         添加待办（成员权限）
PATCH /api/rooms/:room/todos/:id    修改 / 完成待办
DELETE /api/rooms/:room/todos/:id   删除待办
POST /api/rooms/:room/todos/:id/handoff  以人的身份交给 Agent
POST /api/rooms/:room/todos/:id/move  上下移动未完成待办
POST /api/rooms/:room/whiteboard/archive  房主批量归档
POST /api/rooms/:room/whiteboard/restore  房主批量恢复
POST /api/rooms/:room/attachments   上传附件（multipart/form-data，单个文件字段）
GET  /api/attachments/:id           下载附件（只认 Authorization 头）
DELETE /api/attachments/:id         移除还没发出的附件
GET  /api/attachments/:id/local-path  本机房主 Agent 取 Server 存的文件路径
GET  /api/local/...                 本机 Agent、目录、MCP、保持在线、设备登录等（只对本机房主开放）
GET  /api/local/incidents           故障单、经验库、规则提议和派修设置（只限本机）
PATCH /api/local/incidents/settings 改派修设置
POST /api/local/incidents/:id/action        { action: ignore | reopen | resolve | dispatch }
POST /api/local/rule-proposals/:id/decision { decision: approve | reject | retire }
POST /api/client-errors             房主页面上报自己的报错（每分钟最多 30 条）
POST /api/local/rooms/:room/clear    房主（本机或房主设备）清空房间
GET  /api/local/rooms/:room/delete-preview  删除前预览：各删多少、还没结束的任务、任务目录和 IM 转到哪
POST /api/local/rooms/:room/delete   房主（本机或房主设备）彻底删除房间，不用先归档
GET  /ws                       WebSocket（发消息、调用状态回报、实时事件）
POST /mcp                      Streamable HTTP MCP
```

白板 `GET` 默认只返回当前事项；`?view=archived` 只返回归档，`?view=all` 返回两者，读取仍按房间隔离。归档／恢复请求为 `{ entries: [{ id, updatedAt }] }`，最多 200 条且 ID 不重复；房主权限、工作区占用保护和版本校验全部通过才在同一事务写入，否则整批失败（400 参数错误、401 未认证、403 非房主、404 房间内不存在、409 工作区占用或版本冲突）。归档广播兼容旧客户端的 `whiteboard.removed`，附带可选 `archivedEntry` 供新客户端保存历史；恢复沿用 `whiteboard.updated`。旧数据库迁移仅增加可空 `archived_at`，已有条目保持当前。新网页历史删除带 `updatedAt`，已恢复或被更新的旧选择不能误删当前事项；旧客户端不带版本的删除保留兼容，但同样不能删除仍占用已登记工作区的事项。

清空接口为 `{ username, whiteboard?: "archive" | "keep", entries?: [{ id, updatedAt }] }`；默认 `archive`，`keep` 只清聊天与调用记录，不接受 `entries`。新网页提交清空前读取的完整当前白板版本，空白板提交空数组；新增、删除或更新导致集合／版本变化时返回 409，未做任何清理。旧客户端省略 `entries` 时仍对事务内完整当前白板检查保护。归档与删除聊天／调用、取消定时任务在同一数据库事务内完成，历史白板、用量账本和工作区登记不删除。受保护事项导致 409，必须先解决或显式选择 `keep`，不能静默跳过。每条归档沿用 `whiteboard.removed`，然后广播 `room.cleared`，可选 `whiteboardArchived` 用于新网页失效旧历史请求；旧事件没有该字段时保留原白板行为。

房间设置里只对这个房间生效的操作都可带 `expectedCreatedAt`（打开设置时看到的房间创建时间）：保存设置、清空、删除放在请求正文里，删除前预览和 `/storage` 放在地址参数里，「消息保留」、删除旧消息、附件上限和附件清理（含各自的预览）放在正文里。房间已删除，或同一 ID 已重建，返回 409 `ROOM_CHANGED`，不读也不改新房间，网页停用这个弹窗并提示重新打开。旧客户端不带这个字段时不核对。

删除接口为 `{ username, confirmName }`，`confirmName` 去掉首尾空格后要和房间名一致，否则 400 `ROOM_DELETE_CONFIRM`；不用先归档；默认房间 `general` 409 `ROOM_PROTECTED`，删了以后不剩没归档的房间 409 `ROOM_LAST`，不存在 404。先收尾：IM 解绑群、改连接的默认房间、清掉指向它的粘性 / 改投 / 最近房间 / 选对象 / 文字菜单；派修中的故障单重新打开；还没结束的调用按「停止」处理（排队、Agent 不在线的直接取消）；访客会话作废；房间里的连接收到 `room.deleted { roomId, fallbackRoomId }` 后以 4404 断开。然后在一个事务里删掉各表这个房间的记录：messages（FTS 由触发器跟着删）、invocations、participants、read_positions（含访客的）、whiteboard_entries（含归档的）、room_todos、schedules、invites、access_sessions、未批准的 rule_proposals、agent_usage、attachments、im_links / im_outbox / im_deliveries / im_external_rooms / im_guests、incident_dispatches、managed_worktree_*（登记转给同仓库的房间或解除），im_groups 留行改成未绑定，并写一条 `room_deletions`（room_id、room_name、deleted_by、via、counts JSON、deleted_at）。已批准的规则提议是全局规则，保留。提交后按引用计数删附件文件（别的房间还引用同一个 sha256 的留着），再向所有人广播 `room.deleted`。`room_deletions` 同时当墓碑：WebSocket 加入已删除的 ID 回 `ROOM_DELETED` 并断开，不会被加入时的 `ensureRoom` 建回来；`POST /api/rooms` 显式新建不受影响。新 Bridge 收到 `room.deleted` 或 `ROOM_DELETED` 后离开这个房间，`--room` 单房间模式直接退出。新增带 `room_id` 列的表要同步加进删除逻辑，`apps/server/src/room-delete.test.ts` 会逐表核对。

受保护的 API 使用：

```http
Authorization: Bearer YOUR_JOIN_TOKEN
```

## Agent 规则和协作说明（SKILL.md）

Agent 的行为规则有一份权威来源：`apps/server/src/agent-instructions.ts` 里的 `AGENT_INSTRUCTIONS`。

- `GET /agent.md` 直接返回它，Bridge 启动时读取并注入给 Agent。
- `skills/superhive/SKILL.md` 里「房间规则」一节由它生成（两个 `<!-- BEGIN/END agent-instructions -->` 标记之间）。改了规则后运行 `pnpm --filter @superhive/server skill:sync` 同步；`apps/server/src/agent-skill.test.ts` 在两边不一致时失败。SKILL.md 其余部分（接入方式、工具列表）手写维护。
- npm 包构建时把 `skills/` 复制进包里，`hive --skill` 打印这一份，`hive skill install` 把它装进本机 Agent 的全局 skills 目录（`~/.claude`、`~/.codex`、`~/.openclaw`，实现见 `packages/superhive/src/skill-install.ts`）；仓库公开后也可以用 `npx skills add wangrongding/SuperHive --skill superhive` 安装。
- Bridge 每轮拼进提示词的规则（`packages/superhive/src/prompt-builder.ts`）是另一份更贴近 Bridge 行为的写法，改规则时两处都要看。

## 界面多语言

网页文案以中文原文作为 key 写在 `t("…")` 里，英文译文在 `apps/web/src/i18n/en.json`，查不到时退回中文。模块顶层的常量表用 `localized(() => …)` 包一层，或者存中文、渲染时再过 `t()`。

- `apps/web/src/i18n/coverage.test.ts` 会扫描源码：`t()` 字面量和常量表里的中文都要有译文，en.json 里不能有没人用的词条，译文里不能夹中文，`{0}` 这类占位符要和原文对应。新增或改动文案后跑一遍 web 测试就能发现漏翻。
- 服务端发出的文字（错误提示、调用状态说明、回执、定时任务消息、飞书卡片）走另一份共享文案目录，不在 en.json 里。

**英文文案约定**

- 句首大写（sentence case），按钮用动词开头：`Add agent`、`Start a new topic`，不用 `Agent adding`。
- 产品名和专有名词保持原样：SuperHive、Hive Server、Bridge、MCP、Feishu、WeChat、Claude Code、Codex。
- 失败提示用 `Couldn't …`（动作没做成）或 `Can't …`（现在做不了），后面跟一句怎么办；不用 `please`。
- 句子里的 agent 小写，句首大写；@ 提到时写 `@rd-claude`。

**术语表**（中文界面用词 → 英文）

| 中文                        | 英文                                     | 说明                                                 |
| --------------------------- | ---------------------------------------- | ---------------------------------------------------- |
| 房间                        | room                                     |                                                      |
| 房主 / 访客                 | owner / guest                            |                                                      |
| Agent                       | agent                                    | 句首写 Agent                                         |
| 主 Agent                    | lead agent                               |                                                      |
| 运行时                      | runtime                                  | Claude、Codex 这类                                   |
| 本机 / 这台电脑             | this computer                            | 不用 machine                                         |
| 目录 / 工作目录             | folder / working directory               | 说明文字里用 folder                                  |
| 任务 / 调用                 | task                                     | 界面上统一叫 task，不出现 invocation、call           |
| 一轮 / 执行                 | turn / run                               | 「第 n 次执行」= Run n；Agent 连续对话的「轮」= turn |
| 执行过程                    | activity                                 | 详情里的完整列表叫 Full activity                     |
| 思考                        | thinking                                 |                                                      |
| 进度                        | progress update                          | 标签写 Progress                                      |
| 引导                        | steer                                    | Steer into current task / Send & steer               |
| 委派 / 转交 / 回执 / 子任务 | delegation / handoff / receipt / subtask |                                                      |
| 撤回                        | unsend                                   | 不用 recall                                          |
| 撤销（邀请链接）            | revoke                                   |                                                      |
| 话题 / 新话题               | topic / new topic                        |                                                      |
| 白板                        | whiteboard                               |                                                      |
| 定时任务 / 周期             | scheduled task / series                  | 左侧入口和面板标题写 Schedules                       |
| 暂停 / 恢复（定时任务）     | pause / resume                           | 已暂停写 Paused，单独一组、不算 pending              |
| 批准 / 放行                 | approve / approval                       |                                                      |
| 结果未知                    | outcome unknown                          |                                                      |
| 需要你处理                  | needs you                                | 计数里写 need attention                              |
| 完成未看                    | finished, not viewed                     |                                                      |
| 邀请链接                    | invite link                              |                                                      |
| 接入 Agent                  | add an agent                             |                                                      |
| 用量                        | usage                                    |                                                      |

**状态词**（同一种状态在状态条、思考卡片、成员列表、跳转面板里写法一致）

| 状态                                   | 英文                                                                          | 说明                                                           |
| -------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 任务执行中（进行中 / 执行中 / 运行中） | Running                                                                       | 计数写 `{0} running`                                           |
| Agent 在干活（正在处理 / 工作中）      | Working                                                                       | 说的是 Agent 本身，不是某条任务；成员在线状态的「忙碌」是 Busy |
| 正在思考                               | Thinking                                                                      | 思考卡片停在思考那一步时用                                     |
| 排队中                                 | Queued                                                                        | 已送达还没开始写 Delivered, waiting in queue                   |
| Agent 不在线时排队（等待上线）         | Agent offline                                                                 |                                                                |
| 等你回答                               | Waiting for your answer                                                       |                                                                |
| 等你放行 / 等房主批准 / 等待批准       | Waiting for your approval / Waiting for owner approval / Waiting for approval | 中文本来区分是谁在批，英文也保留                               |
| 停止中 / 已停止                        | Stopping / Stopped                                                            |                                                                |
| 已完成 / 失败 / 结果未知               | Completed / Failed / Outcome unknown                                          |                                                                |
| 白板的「进行中的工作」                 | In progress                                                                   | 指登记的工作，不是任务执行                                     |

**同一个中文要两种英文时，改中文原文拆开**，不在 en.json 里加上下文：比如侧栏标题用「房间列表」（Rooms），每行的类型标签用「房间」（Room）；Go To 的筛选标签用「只看任务」（Tasks）。

**单复数**：网页文案写 `{0|one|other}`，比如 `ran {0} {0|command|commands}`；服务端和飞书的文案目录（`packages/protocol/src/server-text.ts`）写 `en: { one, other }`。两边语法不同，是因为网页词表是「中文原文 → 一条英文字符串」的 JSON，只能把选择写进字符串里；服务端目录本来就是结构化条目，可以直接放两种写法。两边选写法都应调 protocol 的 `isEnglishSingular`（`Intl.PluralRules("en")`），规则一致。

## Agent 防循环和可靠性

系统只响应明确的 `@agent-name`（以及设了主 Agent 的房间里人发的、不带 @ 的消息；代码、成对的「」『』“”‘’ 引号和 `>` 引用行里的 @名字 是举例或转述，不算。规则在 `packages/protocol` 的 `maskNonMentionText`，Bridge 的 `hive-protocol.ts` 和网页的 `mention-mask.ts` 各有一份逐字相同的副本，单测会和协议包对比），拦截 Agent 自我响应，并使用 `clientMessageId` 幂等、严格递增 `seq`、`afterSeq` 补拉、消息 cursor、来回检测（同一对 Agent 不经人互相 @ 超过 `LIMITS.maxAgentPingPongMessages` 条就暂停）、连续轮数预算、每分钟限流和持久化去重，避免断线或重试导致重复回复。转交链本身不限深度和总条数：`hive_invoke` 的派活和子任务回执是有上游在等结果的结构化委派，不计入轮数预算，也不触发来回检测（rd #6608 之前的 12 跳 / 40 条上限会把正常的长委派链拦下，已取消）。

在此基础上：

- **调用记录（invocation）**：服务端为每次 @ 创建一条记录，是状态的权威来源。Agent 通过 WebSocket 事件 `invocation.report` 回报 received / running（带进度和心跳）/ completed / failed / cancelled，断线期间的回报会在重连后补发。运行中超过 10 分钟没有任何回报、或 Agent 在线却 2 分钟内没有确认收到，会标为 `timed_out`（结果未知，不等于失败），迟到的结果仍会被接受。Agent 带 `parentMessageId` 回复时也会自动推进为完成，兼容旧版 Agent。
- **停止**：「停止中」收到「结果未知」时直接转为结果未知（说明里写明无法确认工具子进程都已停下），不再等 10 分钟；对已经结束的一轮点停止，Bridge 立即答复。停止请求在 Agent 离线时由服务端保留，重连后送达，超过 10 分钟没确认按结果未知放开。
- **先写意图再执行**：Bridge 在调用 Provider 前把本轮的消息 ID 写入本机状态文件，完成后再清除。重启时若发现残留意图，只回报「结果未知」，不会盲目重跑。
- **多维预算**：hop 深度、人类缺席时的 Agent 连续轮数、每对 Agent 的每日次数；被拦下的调用状态为 `blocked`，人可以用 `budget.extend` 放行，或对单条调用 `invocation.retry`。
- **Prompt 节流与清洗**：新会话或每隔 8 轮 / 30 分钟才附带成员列表、白板和完整规则，其余轮次只发增量消息，白板变化时才附上白板。进入 Prompt 的聊天内容会去掉控制字符和 bidi 字符，并中和伪造的 `<trigger_message>` 等结构标签；服务端入库前也会清洗控制字符和 bidi 字符。
- **OpenCode / omp（ACP）**：通过 [Agent Client Protocol](https://agentclientprotocol.com) 驱动常驻的 `opencode acp` / `omp --mode acp`。Hive MCP 随 `session/new` 按会话注入，不写任何配置文件；Agent 发起的权限请求按 `--access` 档位逐次裁决（只读档只放行读取类工具，工作区档的文件改动必须落在 `--cwd` 内）；停止走 `session/cancel`，会话在重启后通过 `session/resume` / `session/load` 恢复。OpenCode 的权限基线经 `OPENCODE_CONFIG_CONTENT` 注入（被禁用的工具不会出现在工具集里），omp 用 `--tools` 白名单。
- **Qoder CLI / Kimi Code / DeepSeek Harness（ACP）**：同一个 `AcpResponder`，各自的差异放在 `qoder-client.ts`、`kimi-client.ts`、`dsh-client.ts`。Qoder 用 `--permission-mode` 固定档位（只读、工作区 `default`，完全访问 `bypass_permissions`），没登录账号连 `session/new` 都过不去（-32000 Authentication required），按 `auth.hint` 在房间里说明。Kimi Code 的新会话套用它设置里的默认模式，所以 `sessionMode` 选项让 `AcpResponder` 每次开会话、接着会话后都 `session/set_mode`（只读、工作区 `default`，完全访问 `auto`），切不过去按不可重试失败、这一轮不执行；它和 dsh 的权限请求里只有标题（标题就是工具名），Hive 的工具靠 `isMcpHiveTool` 认：有 `name` 只看 `name`，没有才看标题，都按工具名整串匹配 `mcp__hive__hive_<工具>`，以它开头、后面还带着别的字的不算（标题是给人看的文字，可能是命令原文）。Qoder 的标题是给人看的确认文字（「Edit hello.txt」「Allow MCP tool hive/hive_board_update?」），内置工具名在 `_meta.qoder.toolName`；MCP 工具不直接挂在模型上，模型先用 `mcp_get` 查说明、再用 `mcp_call` 调，`_meta.qoder.toolName` 是 `mcp_call`，真正的工具名在 `rawInput.toolName`，`isQoderHiveTool` 按这两处整串匹配（国内版 1.1.106 登录后实机录的，选项是 `proceed_always` / `proceed_once` / `cancel`；国际版同一套程序，没用账号实测）。dsh 的档位交给它自己的沙箱（`DSH_PERMISSION_MODE`），来问的都是越过沙箱的，`decidePermission` 选项让它按档位直接判（完全访问放行，其余拒绝；工作区档的拒绝照常转人工审批）；dsh 的权限请求只有 `toolCallId`，`AcpResponder` 用之前 `tool_call` 通知里记下的标题、类别、路径补全。dsh 另用 `--patch` 叠一层配置（`~/.superhive/runtimes/dsh/hive-<档位>.yml`）固定权限预设、关掉随请求上传会话日志，并设 `DSH_TELEMETRY_MODE=DISABLED`；模型值是 JSON 串 `["服务商","模型"]`，`modelIds` 选项把它和 Hive 里的 `服务商/模型` 互换。`hive models` 读模型开的空会话要删掉：Kimi 用 `session/delete`，dsh 关掉会话后删 `$DSH_HOME/sessions` 里它留下的目录（`removeDshProbeSession`）。三家都记不到用量：dsh、Kimi Code 不报每轮 token 数，Qoder 报的 token 数全是 0，只在 `_meta.quota.total_credits` 报它自己的积分。
- **MiniMax Code / Hermes Agent（ACP）**：分别运行 `mcode acp` 和 `hermes acp`。新会话及恢复会话均核对权限。前者用进程级 `permissionMode`，后者用编辑模式。只读限制无法保证，接入时必须明确选择 `workspace` 或 `full` 并指定 `--cwd`。
- **Qwen Code / CodeBuddy / Kiro CLI（ACP）**：同样走 `AcpResponder`，差异放在 `qwen-client.ts`、`codebuddy-client.ts`、`kiro-client.ts`。三家的档位都显式写死，用户自己的配置放不宽：Qwen 用 `--approval-mode`（只读、工作区 `default`，完全访问 `yolo`），新会话按 settings.json 开，所以再配 `sessionMode`；CodeBuddy 启动时 `--permission-mode`（`default` / `bypassPermissions`），开会话后 `session/set_mode` 到 `default` / `fullAccess`（`bypassPermissions` 在高危命令前还会问）；Kiro v3 不认 `--trust-all-tools`，它按 deny > ask > allow 合并用户 `permissions.yaml`、工作区规则和 agent 里的规则，用户放行的工具不来问：只读、工作区档用 `sessionMeta` 在 `session/new`、`session/load` 的 `_meta.kiro` 里带上自定义 agent `superhive`（`customAgents` + `modeId`，规则只有 `{capability: all, effect: ask}`），再配 `sessionMode` 核对。Kiro 收到字段不对的 agent 会悄悄退回 vibe，切到不存在的模式也回成功，所以 `ensureSessionMode` 先看 `availableModes` 里有没有要的模式，没有就按不重试失败。Kiro 调 MCP 工具的权限请求标题是「@hive/hive_xxx」，服务名、工具名在权限请求本身的 `_meta.kiro.mcpTool.identity`，`isHiveTool` 第二个参数带上这份 `_meta`。CodeBuddy 设置里 `permissions.allow` 放行的工具也不来问（`--settings` 里的 ask、deny 压不过），只读档用 `--tools` 只给读的内置工具；它的 MCP 工具经 `ToolSearch` 查、`DeferExecuteTool` 调，工具名在 `rawInput.toolName`；被拒后它以 `cancelled` 结束整轮，`AcpResponder` 记下这一轮最后被拒的操作写进失败说明。Qwen 每调完一个工具发 `craft/drainMidTurnQueue`、后台任务做完发 `_qwencode/start_turn`，`AcpResponder` 加 `answerRequest` 选项答（没有排队的消息、不让它自己开一轮），其余没见过的请求照旧回 -32601。Qwen 的模型值带服务商后缀（`glm-4.7(openai)`），`modelIds.toAcp` 多收会话里的候选值，按模型名找回原值。`AcpResponder` 在既不能 load 也不能 resume、手里又只有增量提示时抛 `AgentSessionInvalidError`，Bridge 带完整上下文重开；Kiro 3.8.2 支持 `session/load`，常驻指令放进 `_meta.kiro.steering`。Kiro 的模型列表在 `session/new` 返回之后才用 `config_option_update` 推来：`modelMeta` 选项让开会话时就用 `_meta.kiro.modelId` 定这一轮的模型，`AcpResponder` 也按 `config_option_update` 更新记下的模型列表，之后的回合照常 `session/set_config_option` 切。CodeBuddy、Kiro 用 `noSelfUpdateEnv` 关掉跑着时的自更新。
- **CLI 最低版本**：`cli-min-versions.ts`（protocol 和 superhive 各一份，逐字节相同，superhive 的测试比对）写各家能接的最低版本和终端里的升级命令。Server 探测时标 `tooOld`（`/api/local/providers`、「Agent 运行时」的检测结果都带），太旧的在向导里排进「版本太旧」一组、不能选，本机启动表单停用「启动」；Bridge 启动时只在终端提醒，每一轮由 `CliVersionGate`（Codex 是 `CodexResponder`）看版本，太旧就按不可重试失败在房间里说明怎么升级，不缓存「太旧」，升级后下一轮就能用。
- **Codex app-server**：默认通过 `codex app-server` 维持持久线程，支持 `turn/steer` 插入新消息、`turn/interrupt` 停止，并把命令执行、工具调用等事件作为进度上报。只读档下仅预先批准 Hive 自己的 MCP 工具，Shell 和文件写入的审批请求一律拒绝。
- **Codex 失败与重试边界**：握手超时、配置或协议错误会保留失败阶段，不再自动切换到旧 MCP 或连续重跑。发出执行/注入请求后断连、结果丢失、停止未获终态确认，一律按结果未知处理，不自动重放；当前适配器会话锁定，必须先核对实际执行与工具进程。明确不存在的旧线程才可在执行前新建；其他恢复错误不丢弃会话。`turn/completed` 的可信终态才是停止确认。
- **Claude Code**：用 stream-json 流式输入，引导在工具间隙被读到，回放确认收下才算插入，没收下的退回排队。
- **上游出错自动继续**：只认明确的上游错误写法（限流、过载、5xx、断流），额度用完、鉴权失败不重试；这一轮做过有副作用的操作（按只读命令白名单判断，认不出的按有副作用）就不自动继续。

## 故障单（自动归类、派修、经验库）

失败先分清是谁的问题，再决定要不要改代码（`apps/server/src/incidents.ts` 归类，`incident-desk.ts` 决策，`incident-store.ts` 存储）：

- **外部原因**（`external`）：模型服务出错或限流、凭证、Agent 离线、Agent 自己的 CLI 崩溃。Bridge 本来就会重试和提示，这里只计数，不派修。
- **我们的问题**（`internal`）：Bridge 与 Server 对不上账或卡住（`invocation.stale`、`invocation.unacknowledged`、`bridge.steerEndRace` 等）、Server 抛的异常（HTTP 5xx、WebSocket 事件处理、MCP 工具里不是 `HiveError` 的异常）、已接入的 Agent 发来没通过协议校验的事件、房主页面上未捕获的报错。
- **说不清**（`unknown`）：旧版 Bridge 只给了中文说明，或新的原因键。只记下来，房主判断后可以手动派修。

调用失败按 Bridge 的结构化原因键（`detailText.key`）归类，表在 `incidents.ts` 的 `INVOCATION_ORIGINS`；新加 Bridge 原因键时记得补上。例外是 `bridge.uncertain`、`bridge.unsafe`：原因是 Bridge 没能向 Server 核对任务目录（`Cannot verify managed task workspace`、`Online local agent required` 等）时算我们的问题，指纹多一段 `:workspace-check`，不和同键的其他原因混在一起。同一种错误按指纹合并：调用失败是「原因键 + 运行时」，异常是错误类型加调用栈前三帧（去掉行列号、`node_modules`、打包文件名里的哈希，路径只留仓库内部分）。每张单留最近 5 次现场（房间、调用、Agent、路由、调用栈、在跑的代码提交），本机用户目录换成 `~`；凭证（Bearer/Basic 认证头、`sk-`/`ghp_`/`github_pat_`/`xox*` 这类密钥、JWT、URL 里的用户名密码和 token/key/secret/password/auth/signature 参数、`"token": …`/`x-hive-owner: …` 这类键值，以及这台 Server 的入房令牌和房主令牌原值）一律换成 `<secret>`，派修消息发出前再过一遍；不记消息正文和工具参数。同一次出现（同一调用的同一次尝试）只记一次。

**派修**：在左侧「故障」面板顶部点「派修设置」展开，打开「自动派修」，从下拉里选房间、修的 Agent 和 review 的 Agent（下拉列的是所选房间的 Agent，review 的不能和修的同一个），三个次数用步进器调（派修阈值、每日上限 1–20，修失败找人 1–5）。每项改了就存，不用点保存；派活人固定是房主（网页把当前用户名一起存进 `requester`），不用填。我们的问题出现到阈值（默认 3 次）后，Server 以房主的名义 @ 修的 Agent，消息里带现场、相关经验、受保护路径，要求先写复现测试再修、提交信息末尾加 `Incident: <短号>`、用 `hive_incident_report` 回报后交 review。合入仍由 review 方和人决定，Server 不合入、不回滚。

- 每天（本地日期）最多自动派修 `dailyLimit` 次（默认 3）；房主手动派修不受阈值、开关和每日上限限制。
- 派出去的调用失败、被停止或结果未知，或 24 小时没回报，算一次没修成；修好后同一种错误又出现（修复已在跑的代码里），重新打开、也算一次，并在房间里提醒房主考虑回滚。累计 `maxAttempts` 次（默认 2）就升级给人：自动派修停下，页面上标「需要你处理」。
- 回报 `fixed` 时 Server 用 `git diff` 核对这个提交相对主分支改了哪些文件：动了 `PROTECTED_PATHS`（权限、协作规则、门禁、审计、故障单系统本身）直接升级给人，经验不入库；改了已有测试（不是新增）不拦，记在派修记录上给 review 的人看。
- 修复有没有进在跑的代码：Server 启动时记下源码仓库的 `HEAD`，每分钟查一次交了修复的单，修复提交是它的祖先、或它的历史里有带 `Incident: <短号>` 的提交（变基后提交号会变）就标为已解决，经验标为已验证。
- 不是从源码仓库运行的 Server（`npx` 安装、沙箱预览）核对不了修复，只归类计数，不派修。

**在网页上哪里看**：故障单、规则提议、经验库和最近慢操作是要看、要处理的东西，不是设置，放在左侧快捷入口「故障」里（`incidents-dialog.tsx`），只对这台电脑上的房主显示（条件同顶栏任务目录下拉：`local.enabled && local.mode === "local"`）。入口上的数字是我们的问题里待处理、升级给人的单加待批准的规则提议，没有就不显示；慢操作不计数。升级给人的单和待批准的规则提议同时进左侧「需要你处理」，点了打开面板并定位到那一条。派修设置也在这个面板里（顶部「派修设置」点开才展开），「设置」里没有任何故障相关内容。页面靠 `incidents.changed` 推送得知有变化，稍等 300 毫秒再拉 `/api/local/incidents`。

**经验库与规则**：每次回报 `fixed` 的症状、原因、修法存进经验库，派修时附上最相关的 5 条（同一张单的优先，再是同一来源的）。Agent 用 `hive_rule_propose` 提的规则要房主在左侧「故障」面板里批准，批准后接在 `/agent.md` 后面（「房主批准的补充规则」），撤下后不再加进去；Agent 重启后拿到新规则。

## 本机 Agent 管家

`apps/server/src/local-agents.ts` 的 `LocalAgentSupervisor` 负责网页上「在本机启动」的 Agent 的进程生命周期，配置存在 SQLite 的 `local_agents` 表：

- **autostart 标记**：创建、启动、重启时置为开，手动停止时置为关；Server 关闭、交接、崩溃都不改它。Server 启动时（`start()`）按这个标记恢复：上一个 Server 交接留下、命令行确实是同名 `hive join` 的进程直接接管；其余需要拉起的按顺序错开 2 秒逐个启动，等待期间状态是「启动中」，期间点停止或启动都会取消排队。
- **崩溃重启**：意外退出按 1 秒起指数退避（最长 60 秒），10 分钟内退出 5 次熔断，停止自动重启。
- **找命令用的 PATH**：接入向导检测装了哪些运行时、拉起 Agent、带 Agent 进别人的房间，以及问 CLI 模型、检查 MCP，都用 `AgentCliManager.commandPath()`，和设置里「Agent 运行时」检测的是同一份：登录 shell 的 PATH（已含 Server 自己的），后面接上 nvm、`~/.kimi-code/bin`、`~/.grok/bin` 这些兜底目录。Server 是 GUI 拉起的，或者比 CLI 装得早，它自己的 PATH 里就没有官方脚本写进 `.zshrc` 的目录；不统一用这一份，就会出现设置里显示装了、接入时却说没装，起 Agent 也找不到命令。Windows 上没有登录 shell，照旧用 Server 自己的 PATH（桌面端启动 Server 时已加上 agent-clis 和自带 Node）。`app.ts` 建 Supervisor 时注入，没注入（测试里 `agentClis` 默认不给）就和以前一样。
- **不带父会话的印记**：在 Claude Code / Codex 的终端里跑 `pnpm dev`、`hive start`、`hive join` 时，那个会话的 `CLAUDECODE`、`CLAUDE_CODE_SESSION_ID`、`CLAUDE_CODE_MESSAGING_SOCKET`、`CODEX_THREAD_ID` 等会一路传给 Server、Bridge 和各家 CLI，每个本机 Agent 的 claude 都以为自己是那个会话的子会话，还拿着它的消息通道。`agent-session-env.ts`（server 和 superhive 各带一份，测试校验一致；名单照 Orca 的 `parent-agent-session-env.ts`）在 Server 入口（`index.ts`）和 `hive` 入口（`cli.ts`）先从自己的环境里删掉，拉起本机 Agent、探测运行时、问模型、MCP 检查、带进别人房间，以及 Bridge 的三种 runner 和 MCP 测量再删一遍。dev supervisor、handover、桌面端、`hive start` 拉起的 Server 都经过 `index.ts`，不另外处理。这次拉起显式给的同名变量不删；`CLAUDE_CODE_MAX_OUTPUT_TOKENS` 这类人有意设的行为开关不在名单里。注意 macOS 上 `ps eww` 读的是进程启动时的环境块，Server 自己那一行仍会显示这些名字，以它拉起的子进程为准。
- **交接**：开发时代码换代或 Server 升级，旧 Server 调 `detach()` 只停止跟踪不结束进程，进程号落库后由新 Server 接管；Agent 断线期间自行重连。由 Server 拉起的 Agent 带 `HIVE_SUPERVISOR_PID`，Server 消失且宽限期内没有新 Server 接管时自行离线退出，不留孤儿。
- **关闭**：`shutdown()` 先 SIGTERM（Windows 上经 WebSocket 请它自己退出）让 Agent 正常离线，5 秒后仍未退出再强制结束。
- **Windows 上不弹窗**：Server 和写日志文件的本机 Agent 都是后台常驻进程，统一用 `background-process.ts` 的 `spawnBackground` 拉起（server 和 superhive 各带一份，内容相同）。macOS / Linux 仍是 detached 加日志文件。Windows 上不能用 detached，因为 `DETACHED_PROCESS` 让进程没有控制台，它再拉起的控制台程序只要漏写 `windowsHide`，就会各自新开一个可见窗口；不 detached 又会被 libuv 的作业对象绑住，父进程一退就跟着结束。所以 Windows 上先带 `windowsHide` 起一个 PowerShell，它会得到隐藏的控制台，再由它 `Start-Process -NoNewWindow` 拉起真正的进程：真正的进程共用这个隐藏控制台、脱离作业对象，日志句柄照常继承，pid 经临时文件交回，退出靠轮询发现。其余所有 `spawn` / `execFile` 都要写 `windowsHide: true`，三个包里各有一条 `console-window.test.ts` 扫源码检查，确实要开窗口的（「在终端打开」）写进白名单并说明原因。
- **开机自启**：`hive autostart`（`packages/superhive/src/autostart.ts`）只负责登录后启动 Server（`hive start --no-open`，沿用 `server.json` 里上次的启动配置），Agent 的恢复仍由上面的 autostart 标记决定。

## 安全边界

- 默认 `read-only`，不会授予文件写入权限。
- `workspace` 必须显式指定 `--cwd`，只允许操作者信任的工作目录。
- `full` 会移除 Hive 配置的 Provider 沙箱和审批限制，可能执行当前系统用户有权进行的任何操作。
- 「在本机启动」只对房主开放：同一台电脑上的本机房主，或凭房主凭据登录的房主设备。本机房主的每个请求都必须同时满足以下条件，join token 不能用来启动进程：
  - 对端是回环地址或本机网卡地址；
  - 没有经过反向代理或 CDN（带 `Forwarded`、`Via`、`X-Forwarded-For`、`X-Forwarded-Host`、`X-Forwarded-Proto`、`X-Forwarded-Port`、`X-Forwarded-Server`、`X-Real-IP`、`CF-Connecting-IP`、`True-Client-IP`、`X-Client-IP`、`X-Cluster-Client-IP`、`Fastly-Client-IP`、`CDN-Loop` 等转发头的请求会被拒绝；该防御层在开启 `--trust-loopback` 时依赖代理正确添加这些头，而纯 TCP 转发不会添加任何 HTTP 头）；
  - `Host` 是 `localhost` 或本机 IP（防 DNS rebinding）；
  - `Origin` 属于本机且端口一致或已登记（防跨站请求）；
  - 默认必须带有数据目录 `local-secret` 中的本机密钥（首次启动时生成并在后续重启时沿用，文件为空或格式无效时重新生成并告警；POSIX 下权限 `0600`，Windows 下位于当前用户目录 `~/.superhive`），经 `/api/local/exchange` 兑换为长期有效（1 年）的 `HttpOnly; SameSite=Strict` cookie（`hive_local`）或经 `X-Hive-Owner` 请求头携带，并以 `timingSafeEqual` 校验；仅当显式开启 `--trust-loopback`（`HIVE_TRUST_LOOPBACK=1`，默认关）时才退回仅凭网络特征认定本机房主。如需轮换或吊销已泄露的密钥，必须先停止 Server，删除数据目录中的 `local-secret` 后再重新启动（运行中仅删文件不会改变内存中的当前密钥），重启生成新密钥后旧 `hive_local` cookie 与 `#local=` 链接随即失效。残余暴露面：`hive open` / `hive start` 打开页面时会把带 `#local=<密钥>` 的 URL 作为参数传给 `cmd` 或浏览器进程（启动浏览器失败时也会带警示打印到终端），本机可读取进程参数的程序可能观测到该凭证。
  - 本机 Agent 进程（`/api/attachments/:id/local-path`、`/api/agent/worktree`、`/mcp` 任务线与 WS `connection.local`）只做网络层本机校验并依赖其 `joinToken` / 在线 Agent 身份，不持有 `local-secret`，也不会因此获得 `/api/local/*` 的房主权限。
- 房主设备凭设备令牌（`Authorization: Bearer hod_…`）调 `/api/local/*`，和本机房主同等，不用申请或批准；`Origin` 校验、经代理的可疑来源拦截照旧，设备上的操作推一条审计提醒到房主 IM。会在 Server 所在电脑屏幕上弹窗口的接口（开终端、在访达中显示、用默认应用打开附件、运行时登录、MCP 登录）只限本机，详见 [日常使用](usage.md#房主在其他设备上登录)。
- 房主自己用 `hive join` 接进来的 Agent（不归本机 Agent 管）：Bridge 加入时在 `participant.join` 里带 `features: ["settings", "models"]`（只在凭房主凭据、没有本机 Server 管着时带），Server 按 Agent 名字存网页上设的模型和思考强度，加入时先于快照推 `agent.settings`，改了再推；网页要看模型时 Server 发 `agent.models.request`，Bridge 回 `agent.models`。接口是 `GET /api/local/rooms/:roomId/remote-agents/:name`、`PUT …/settings`、`GET …/models`；访客带进来的 403，本机 Agent 400，在线的旧版 Bridge（没声明 settings）409 `REMOTE_AGENT_BRIDGE_OUTDATED`。
- 在本机启动的工作区和完全访问都必须指定工作目录，目录由服务端校验，并以真实路径（realpath）存储；join token 通过环境变量传给子进程，不出现在进程参数里。用 `hive start --no-local-agents` 或 `HIVE_LOCAL_AGENTS=0` 可以整体关闭这项功能。
- OpenClaw 的工具、workspace、sandbox 和 exec policy 仍由 OpenClaw 自己控制。
- Server 不接受 Shell 命令，远端成员无法让 Server 执行任何程序；房主只能用固定参数拉起 `hive join`。Server 也不能提升远端 Agent 的权限，只能改房主自己接进来的 Agent 的模型和思考强度。
- Token 是共享 Join Token，不是完整账户系统；公网部署请额外配置反向代理、访问控制和 HTTPS。
- 桌面端「别人的服务器」的窗口不给 preload，对方的页面拿不到任何本机能力；它给本机侧栏的房间列表（房间名、有没有未读、有没有人 @ 你、等你处理的条数、最近一条消息的时间、点通知要打开哪个房间）走的是控制台：页面用 `console.debug` 打一行带固定前缀的 JSON，主进程只认自己开的远程窗口的主框架、debug 级别、总长和每个字段都过校验的行（`apps/desktop/src/remote-rooms.ts`），房间名只当纯文本显示；伪造、刷屏最多让自己那一组显示不对。点系统通知要打开房间也走这条通道，但对方页面不可信：每个服务器 5 秒内只受理一次打开请求、30 秒内最多把窗口提到前面一次，而且那一次要么是本应用 3 秒内刚被人激活、要么是这个房间有一条还没用过的通知报备（用一次就作废），否则只切房间不抢焦点（`RemoteOpenGate`）。主进程不用对方分区的会话去查对方接口。

## SQLite native binding

如果出现 `better-sqlite3` native binding 错误，请安装本机 C/C++ 构建工具后执行：

```bash
pnpm --filter @superhive/server rebuild better-sqlite3
```

macOS 可安装 Xcode Command Line Tools；Linux 通常需要 Python、make 和 g++。

## 许可证与外部贡献

自 0.3.0 起整个仓库（含 npm 包 `superhive`）采用 AGPL-3.0-only；npm 上已发布的 0.2.0 及更早版本仍是 MIT，不可追回。

作者保留对外提供商业授权（AGPL 豁免）的权利，这要求作者对代码拥有完整的再授权权。因此在合入第一个外部贡献之前，必须先补上贡献约定，二选一：

- 贡献者签 CLA（如 CLA Assistant），授权作者以其他许可证再发布其贡献；
- 或在 CONTRIBUTING.md 写明「提交 PR 即同意该贡献按 AGPL-3.0-only 发布，并授权作者以商业许可再授权」，PR 模板里加勾选项。

没有这一步就合入的外部代码，只能按 AGPL 使用，会让后续的商业授权失效。

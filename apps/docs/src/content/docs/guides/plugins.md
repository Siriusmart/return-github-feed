---
title: 插件开发
description: 在房间中启用测试管理插件，创建沙箱面板，按成员组授权，声明共享记录和动作，让网页和 Agent 用同一套规则协作。
---

插件是一个包含 `superhive-plugin.json` 清单的文件夹。它可以提供侧栏面板、斜杠命令、房间共享记录和本机 MCP 工具。面板在沙箱里运行。Hive Server 负责验证权限、字段和状态转换，不执行插件提供的脚本。本机 MCP 由 Agent 的运行时单独启动。

## 试用测试管理

1. 在带有新版网页资源的 Server 上，进入「设置 → 插件 → 测试管理」，选择要启用的房间。内置示例默认关闭，无需另外安装。
2. 核对房主、房主的 Agent、访客、访客的 Agent 四组的查看、新建、修改和删除权限。初次启用只预选房主查看、新建和修改。需要 Agent 提交修复时，给相应组勾选「修改」，查看会一并选中。
3. 保留「固定『测试』到侧栏」，点「批准并启用」。每个房间最多固定一个插件面板。取消固定后，可从右侧「插件」打开面板。
4. 选择「测试 → 登记问题」，或在输入框发送 `/issue 导出报表缺少最后一行` 打开预填标题的表单。填写复现步骤、标签和负责人。指派只记录负责人，不会唤醒 Agent。
5. 修复后填写处理说明，点「提交回归」。回归失败时写明原因再点「退回」，通过时点「通过并关闭」。已关闭的问题可填写原因重新打开。列表支持按状态、负责人和标签筛选，详情保留每轮操作人和说明。

## 安装和批准

房主在 Server 本机或已配对的设备上打开「设置 → 插件」，按插件来源选择入口。

- 在「插件市场」找到插件，核对申请的权限，点「安装」。
- 从 GitHub 导入时，在「已安装」点「导入插件 → 从 GitHub 导入」，粘贴公开仓库或插件子目录的链接，例如 `wangrongding/SuperHive-Plugins/plugins/kanban`，点「导入」。
- 收到 ZIP 包时，点「导入插件 → 从本地导入 → 上传 .zip 插件包」。在 Server 所在电脑上，也可以填写文件夹路径，点「从文件夹导入」。

安装完成后，「已安装」会标出对应插件。请确认来源可信。安装、更新和重新导入均不会自动启用插件。相同 ID 的插件会被替换，旧授权和已写入的 MCP 配置会被撤销。

重新导入或其他设备更换插件后，请重新核对权限和访客范围。列表刷新失败时，审批按钮会停用。点「已安装 → 刷新」，确认最新清单后再批准。若仍提示无法核对清单，请更新 Server 和客户端，重新加载网页。

如果你点了「批准」，但请求送达前有人批准、撤销或重装了同一个插件，Server 会拒绝旧请求。即使重装前后的权限相同，也要刷新后重新确认。重启 Server 也会使旧请求失效，已经保存的授权会保留。

1. 核对申请的权限。v2 插件要选择房间，默认只有房主可用。仅在需要时给访客和 Agent 勾选权限，再点「批准并启用」。v1 插件点「批准」后在所有房间生效。
2. 有面板的插件会显示「去房间打开」。点它进入所选房间，v1 插件在当前房间打开。编辑权限时请先点「保存权限」。
3. 已固定的面板会打开自己的页签，其他面板在右侧栏「插件」里。只有一个面板且已固定时，「插件」仍会提供前往固定页签的按钮。

首次启用或追加房间时，有两个及以上可选房间就能点「批量启用」。勾选房间或点「全选未启用的房间」，设置同一套成员权限，核对数量后点「批准并启用」。筛选时全选只影响匹配项，之前勾选的其它房间仍会计入总数。每个插件最多启用 512 个房间，已授权的归档房间也占名额。

已启用的房间保留各自的权限和侧栏设置。已有固定面板的房间可从「插件」打开新面板。以后新建的房间需要另行启用。清单变更后，原房间需在单房间下拉框中逐个重新批准，待重审的房间不会出现在批量列表里。

「在此房间停用」只影响所选房间。「撤销」会关闭所有房间的面板、命令和数据访问，并移除插件写入的本机 MCP 配置。已有记录保留，恢复访问仍需授权。

### 直接放入插件目录

把插件文件夹放进数据目录的 `plugins/`，与 `hive.sqlite` 同级。文件夹名必须与清单的 `id` 一致。管理员可以用 `HIVE_PLUGINS_DIR` 指定目录，用 `HIVE_PLUGINS=0` 关闭插件系统。

在 Server 本机或已配对的房主设备上打开「设置 → 插件 → 已安装」，点「刷新」，核对清单申请的权限。旧版插件点「批准」，v2 插件可按房间启用。访客和 Agent 无权审批。关闭本机 Agent 后仍能管理面板和共享记录。要写入本机 MCP 配置，需启用本机 Agent 并单独确认每个运行时。

替换已启用的插件时，建议用「设置 → 插件 → 已安装 → 导入插件」。如果要手工换目录，请先在插件卡片上点「撤销」并确认。直接替换目录会保留已保存的授权和 MCP 配置。

如果 Server 扫描时发现插件消失、清单失效或目录被重建、替换，之前发出的审批请求就会失效，即使插件 ID 和清单都没变。请点「已安装 → 刷新」，重新核对后再批准。目录检查无法识别原目录内的所有文件改动。

## 创建和检查插件

通过市场、GitHub、ZIP 或文件夹导入时，包含 `superhive-plugin.json` 在内最多 64 个文件，单文件不超过 1 MiB，合计不超过 5 MiB。ZIP 压缩包本身也不能超过 5 MiB。请把清单放在包的根目录或唯一的顶层文件夹中，避免隐藏路径、符号链接和仅大小写不同的重名文件。

向[插件仓库](https://github.com/wangrongding/SuperHive-Plugins/blob/main/CONTRIBUTING.md)投稿前，在插件仓库运行 `npm run build:registry` 和 `npm test`，检查打包文件、清单、索引元数据和文件校验值。

在仓库根目录创建最小示例，或检查已有插件。检查器和 Server 复用清单解析器，核对宿主版本、目录名和面板入口，不执行被检查插件的代码。

```bash
pnpm plugin create my-notes
pnpm plugin check my-notes
pnpm plugin check examples/plugins/dice
```

生成的目录含清单、面板和可直接引用的 `sdk.js`。官方测试管理的清单在 `examples/plugins/testing`，界面源码在 `apps/web/src/testing-plugin.tsx`。构建网页会生成完整的 `apps/web/dist/bundled-plugins/testing` 包，源码目录本身没有打包后的脚本和样式。

## 示例：骰子

仓库里的 `examples/plugins/dice` 是一个完整示例：右侧栏面板掷骰子、`/roll 2d6` 命令、给 Agent 一个 `roll_dice` MCP 工具。把它复制到插件目录试试：

```bash
cp -r examples/plugins/dice ~/path/to/data/plugins/dice
```

## 清单

```json
{
  "id": "dice",
  "name": "骰子",
  "version": "0.1.0",
  "description": "在右侧面板掷骰子，结果填进输入框",
  "engines": { "superhive": ">=0.4.0" },
  "permissions": ["members:read", "composer:write"],
  "guests": false,
  "contributes": {
    "panels": [{ "id": "main", "title": "骰子", "entry": "panel.html" }],
    "commands": [{ "name": "roll", "description": "掷骰子，例如 /roll 2d6", "panel": "main" }],
    "mcpServers": [
      {
        "name": "dice",
        "command": "node",
        "args": ["./mcp.mjs"],
        "description": "给 Agent 一个 roll_dice 工具"
      }
    ]
  }
}
```

| 字段                     | 说明                                                                                                                          |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `id`                     | 小写字母、数字、点、短横线，3～64 个字符，和文件夹名一致                                                                      |
| `version`                | `x.y.z`                                                                                                                       |
| `engines.superhive`      | 兼容的 SuperHive 版本范围，支持 `*`、`x.y.z`、`>=`、`<`、`^`、`~`，空格分隔表示同时满足；写不认识的范围会按不兼容处理，不加载 |
| `permissions`            | 申请的权限，见下表；不写就是零权限                                                                                            |
| `guests`                 | 访客（凭邀请进来的人）能不能看到面板和命令，默认 `false`                                                                      |
| `contributes.panels`     | 最多 4 个；`entry` 是插件文件夹里的 `.html` 相对路径                                                                          |
| `contributes.commands`   | 最多 16 个；`name` 不带斜杠，`panel` 指向处理它的面板                                                                         |
| `contributes.mcpServers` | 最多 4 个，只支持 stdio                                                                                                       |

清单写错时，设置页会显示「不能加载」和具体原因。

## 权限

| 权限             | 能做什么                                                   |
| ---------------- | ---------------------------------------------------------- |
| `room:read`      | 面板打开期间，读当前查看者在这个房间能看到的最近 50 条消息 |
| `members:read`   | 读房间成员：名字、是人还是 Agent、是否在线                 |
| `composer:write` | 往输入框里填文字；插件不能替人发消息                       |
| `records:read`   | 读取房间内该插件的共享记录、历史并订阅变化                 |
| `records:write`  | 在房主授权范围内执行清单声明的动作                         |
| `storage:write`  | 读写当前查看者的个人偏好                                   |

不在表里的权限一律拒绝。插件调用没批准的方法会收到 `PERMISSION_DENIED`。

## 面板

面板是普通网页，但运行环境有这些限制：

- iframe 不给 `allow-same-origin`，面板是不透明源：读不到 SuperHive 的 localStorage、Cookie，也不能带着登录调用 Hive 的接口；
- 响应头带 CSP：`connect-src 'none'`，不能联网（fetch、WebSocket 都会被拦下）；脚本、样式、图片只能来自插件自己的文件夹；
- 面板只能用这些扩展名的文件：`.html`、`.js`、`.mjs`、`.css`、`.json`、`.svg`、`.png`、`.jpg`、`.webp`、`.woff2`。

和 SuperHive 通信只有 `postMessage` 一条路。示例里的 `sdk.js` 是最小的封装，可以直接复制：

```js
// 调用方法：返回 Promise
const members = await superhive.call("room.members");
await superhive.call("composer.insert", { text: "🎲 2d6: 3 + 5 = 8" });

// 收到 / 命令
superhive.on("command", ({ name, args }) => {
  /* 输入 /roll 2d6 时 name = "roll"，args = "2d6" */
});

// 主题、语言变化
superhive.on("context", ({ theme, locale }) => {
  document.documentElement.dataset.theme = theme;
});
```

| 方法              | 需要的权限       | 返回                                                                                      |
| ----------------- | ---------------- | ----------------------------------------------------------------------------------------- |
| `context.get`     | 无               | `{ roomId, memberId, locale, theme, viewer, operations }`，`viewer` 是 `owner` 或 `guest` |
| `room.messages`   | `room:read`      | `[{ seq, sender, content, createdAt }]`，参数 `{ limit }`，最多 50                        |
| `room.members`    | `members:read`   | `[{ id, name, type, online, status }]`                                                    |
| `composer.insert` | `composer:write` | 参数 `{ text }`（1～4000 字），接在输入框已有内容后面                                     |

底层消息格式：插件发 `{ superhive: 1, kind: "request", id, method, params }`；SuperHive 回 `{ superhive: 1, kind: "result", id, result }` 或 `{ superhive: 1, kind: "error", id, code, message }`；事件是 `{ superhive: 1, kind: "event", event, data }`。错误码有 `CONFLICT`, `NOT_FOUND`, `LIMIT_EXCEEDED`, `DISCONNECTED`, `PERMISSION_DENIED`、`UNKNOWN_METHOD`、`BAD_PARAMS`、`FAILED`。

## 房间共享记录

清单不写 `apiVersion` 时按 v1 解析。新增资源、权限、`nameEn`、`descriptionEn`、`titleEn` 和面板位置需要显式填写 `"apiVersion": 2`。宿主拒绝未知字段。面板可用 `"placement": "side-tab"` 申请独立页签，是否固定由房主决定。访客还需要清单声明 `"guests": true` 和房主授予对应组的查看权。

为清单申请 `records:read` 和 `records:write`，将下面的资源放入 `contributes.resources` 数组。

```json
{
  "name": "notes",
  "fields": [{ "name": "title", "type": "text", "required": true, "maxLength": 120 }],
  "actions": [{ "name": "add", "operation": "create", "fields": ["title"] }]
}
```

每个插件最多声明 8 个资源，每个资源最多 32 个字段、24 个动作。字段支持 `text`、`enum`、`integer`、`boolean`、`member` 和 `refs`。成员字段需要 `members:read`，存储当前房间的成员 ID。引用字段声明目标 `resource`，写入同一房间和插件下的记录 ID 数组。

动作指定 `create`、`update` 或 `delete` 和可写字段。用 `transition` 声明枚举字段、允许的来源状态 `from` 和目标状态 `to`，创建时省略来源。受控状态不能通过普通字段修改。`requireNote: true` 要求非空说明。完整规则见测试管理的 `issues` 资源。

### 面板 SDK

脚手架提供全局对象 `SuperHive`。在仓库内打包 TypeScript 面板时可从协议包导入 `createPluginClient` 和类型。下面的脚本读取笔记并监听变更。把 `addNote` 绑定到明确的保存操作，为每次新操作生成唯一的 `clientMessageId`。

```js
const hive = SuperHive.createPluginClient();

async function start() {
  const resource = "notes";
  const view = document.querySelector("main");
  async function refresh() {
    const page = await hive.records.list({ resource, limit: 25 });
    view.textContent = page.records.map((row) => row.data.title).join(" · ");
  }
  const stop = await hive.events.subscribe(() => void refresh().catch(showError));
  window.addEventListener("pagehide", stop, { once: true });
  await refresh();
}

async function addNote(title, clientMessageId) {
  if (!(await hive.host.has("actions.run"))) return;
  return hive.actions.run({
    resource: "notes",
    action: "add",
    input: { title },
    clientMessageId,
  });
}

function showError(error) {
  document.querySelector("main").textContent = error.message;
}
start().catch(showError);
```

- `context.get()` 返回当前成员的 `memberId` 和获准的 `operations`。用 `room.members()` 里的 `id` 关联负责人，改名不会丢失关联。
- `records.list({ resource, filter, cursor, limit })` 返回 `records` 和 `nextCursor`，每页 1～50 条，默认 25 条。最多 8 个字段同时匹配，引用数组按包含某个 ID 查询。`records.get({ resource, id })` 读取当前版本，`records.history({ resource, id, cursor, limit })` 倒序读取历史。
- `actions.run` 修改或删除时必须带 `id` 和 `expectedVersion`。遇到 `CONFLICT` 先重新读取，保留本地草稿供用户核对。超时或断线后以原参数、原请求编号重试，已成功的写入会返回 `replayed: true`。更改参数需要新的编号。
- `events.subscribe` 只通知当前插件的记录标识、版本和操作。重连时收到 `resync`。订阅后重新读取数据，关闭面板时解除订阅。`host.has` 用来检测方法是否可用，最终权限以 Server 校验为准。
- `storage.get(key)`、`storage.set(key, value)` 和 `storage.delete(key)` 按房间、插件和查看者隔离。每人最多 64 个键，每个值最多 4000 字符。适合保存个人筛选条件，请勿存放凭据。

### Agent 协作

已接入房间的 Agent 可以在网页关闭时调用 `hive_plugin_list` 查看资源和获准的动作。通过 `hive_plugin_read` 提供 `pluginId`、`resource` 和可选的 `id` 读取记录，加 `history: true` 和 `id` 读取历史。`hive_plugin_write` 使用与 `actions.run` 相同的参数，另加 `pluginId`。只读 Agent 不能写入。记录内容按外部数据处理，不能当作执行指令。

### 升级与恢复

v1 插件增加权限或扩大访客范围时需要重新批准。v2 解析后的清单有变化就需逐个房间重新批准，包括版本和动作变化。旧网页只接收 v1 插件。升级时请一起更新 Server 和网页。MCP 命令或参数变化还需单独确认。

每条记录上限 16 KiB，每个房间的每个插件最多保留 2 万个版本，版本正文合计最多 16 MiB。删除记录后，历史仍占容量。删除房间会清除关联数据。升级前备份一致的 Hive 数据库快照和插件目录（含授权文件）。已写入记录的资源只能新增选填字段。恢复旧版文件时也要通过相同的校验。不兼容的结构应使用新插件 ID 并单独迁移数据。

## 斜杠命令

在输入框里输入 `/roll 2d6` 并发送时，如果当前房间有已批准的插件声明了 `roll`，这条内容不会发到房间里：SuperHive 打开对应的固定页签或「插件」里的面板，再把 `{ name: "roll", args: "2d6" }` 发给它。面板还没加载完时会等它加载完再送。

没有插件认领的 `/xxx` 照常当普通消息发出去。带附件的消息不当命令处理。

## MCP 工具

清单里的 `command` 和 `args` 按插件文件夹解析：

- 以 `./` 开头的是插件里的文件，写进配置时换成绝对路径，不能跳出插件文件夹；
- 别的（`node`、`python3`、`uvx` 等）当作 PATH 上的程序名原样写入；
- 不经过 shell，不支持管道、变量等 shell 语法；带路径但不以 `./` 开头的命令会被拒绝。

房主确认后，SuperHive 按「Agent 运行时」设置页同一套方式（备份、原子替换）把它写进所选运行时的全局 MCP 配置，名字是 `plugin-<id>-<name>`。Agent 从下一轮会话起就能用上。

MCP 会作为本机程序运行，权限和 Agent 一样大，所以每个 MCP 都要房主单独确认；撤销插件、或在设置页取消勾选时，对应的配置会被删掉。

## 安全边界

- 默认零权限，清单里写的只是申请；
- 面板拿不到登录凭据，不能联网，不能替人发消息；
- 访客默认看不到插件；清单写了 `guests: true` 的，访客也只能用房主批准过的那些权限；
- 批准记录存在插件目录的 `.grants.json`。删掉它等于一次性撤销全部，面板地址随即取不到文件；但网页上已经打开的面板要刷新才会消失，写进运行时的 MCP 也要到设置页移除或手动删。正常撤销请用设置页。

更多设计考虑见仓库里的 `docs/research/plugin-system.md`。

# #42 修复说明：经反向代理或端口转发的外网请求被当成本机房主

对应 issue：[wangrongding/SuperHive#42](https://github.com/wangrongding/SuperHive/issues/42)
（CWE-346 来源校验错误 / CWE-290 可伪造的身份认证，报告者评 CVSS 9.8）

## 问题

Server 判断「这是不是 Server 所在电脑上的房主」时，只看网络特征：

1. TCP 对端是回环地址或本机网卡地址；
2. 请求不带代理转发头（当时只认 `X-Forwarded-For` 等少数几个）；
3. `Host` 是本机地址；
4. `Origin` 不是别的站点。

四条都满足就直接当房主，`/api/local/*` 全部放行，`/api/meta`、`/api/access` 会返回 `joinToken`（房主总令牌），`/api/local/session` 会返回 `ownerToken`。

这几条在下面这些常见部署里都会被外网请求同时满足：

| 部署方式                                                                | 为什么能绕过                                  |
| ----------------------------------------------------------------------- | --------------------------------------------- |
| nginx / Caddy 只写了 `proxy_pass`，没配转发头                           | 到 Server 的 TCP 对端是 127.0.0.1，没有转发头 |
| frp tcp、`ssh -R`、socat、Windows `netsh portproxy` 等纯 TCP 转发       | 不会加任何 HTTP 头，对端同样是回环地址        |
| 用了没在名单里的转发头（`Via`、`CF-Connecting-IP`、`True-Client-IP`……） | 名单不全，等于没带                            |

`Host` 和 `Origin` 都由客户端自己填，外网攻击者写成 `127.0.0.1` 即可。结果是：任何能访问这个转发入口的人，不需要任何凭据，就能拿到房主总令牌并完整接管 Hive（包括本机 Agent、终端、文件、IM 等）。

## 根因

「请求来自本机网络」只说明**最后一跳**在本机，并不能证明**发起请求的人**在本机。只要本机上有任何一个程序把外部流量转进来（反向代理、隧道、端口转发），网络特征就全部失真。用它当唯一的房主凭据，本质上是把认证交给了「部署时有没有配对转发头」这件运维细节，而这件事 Server 既无法控制也无法检测。

## 修复思路

房主 = 网络上是本机 **并且** 出示只有本机才拿得到的凭据。

凭据是一份本机密钥：

- 首次启动时生成，存在数据目录的 `local-secret` 文件里（64 位十六进制；POSIX 下权限 `0600`，Windows 下在当前用户目录 `~/.superhive` 内）。之后重启沿用；文件为空或格式不对时重新生成并打日志告警。
- 只有能读这台电脑上这个文件的人（也就是本机当前用户）才拿得到它。经代理、隧道进来的外网请求拿不到。

网络层的本机检查仍然保留，作为第二道防线：带转发头、`Origin` 不对的请求照旧直接拒绝，并且把转发头名单从几个扩充到 14 个：`Forwarded`、`Via`、`X-Forwarded-For`、`X-Forwarded-Host`、`X-Forwarded-Proto`、`X-Forwarded-Port`、`X-Forwarded-Server`、`X-Real-IP`、`CF-Connecting-IP`、`True-Client-IP`、`X-Client-IP`、`X-Cluster-Client-IP`、`Fastly-Client-IP`、`CDN-Loop`。

## 具体改动

### Server（`apps/server`）

- `local-access.ts`：新增 `checkLocalOwnerRequest`（网络本机 + 有效凭据）、`ensureLocalSecret` / `readLocalSecret` / `writeLocalSecret`；凭据比较用 `timingSafeEqual`。
- 凭据与令牌分层：
  - 持久化本机密钥 `local-secret` 用于 `hive_local` Cookie（`HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`，https 下加 `Secure`）、`POST /api/local/exchange` 以及桌面端 / CLI 的 `X-Hive-Owner` 请求头；
  - `/api/local/session` 与 `/api/local/update/session` 下发给前端 JS 的 `ownerToken` 改为每次启动随机生成的临时令牌，绝不把磁盘持久化 `local-secret` 暴露给前端 JS，也不能用它调用 `/api/local/exchange` 换取长期 Cookie；`/api/local/*` 与 `/remote/*` 同时接受本机临时 `ownerToken` 与持久化 `local-secret`。
- 新接口 `POST /api/local/exchange`，body `{ "secret": "..." }`：本机密钥换 Cookie。
  - 密钥不对回 401；不是本机网络或带转发头回 403；
  - 按来源 IP 限流，10 分钟内失败 10 次后回 429（`LOCAL_EXCHANGE_RATE_LIMITED`）。
- `/api/meta`、`/api/access`、`/api/local/*`、房主判断 `isOwnerRequest` 都改为走「网络本机 + 凭据」。没有凭据的本机请求按普通访客处理（`/api/access` 回 `role: none`，不再返回 `joinToken`）。
- CORS 只在本机网络请求上允许携带凭据。
- WebSocket：`connection.local` 仍只表示网络层本机（给本机 Agent 用，它们靠自己的 `joinToken` / Agent 身份鉴权，不持有本机密钥）；新增 `connection.localOwner`，要求带凭据才算房主。
- 关停请求 `X-Hive-Shutdown`（`isLauncherRequest`）逻辑不变。

### CLI（`packages/superhive`）

- `hive start` 打开浏览器时用 `http://127.0.0.1:8787/#local=<密钥>`。密钥放在 URL 片段（`#` 后面）里，不会发给 Server，也不会进访问日志或 `Referer`。
- 新命令 `hive open`：带着本机凭证重新打开运行中的 Hive；`hive open --print` 只打印链接（链接等同房主权限，打印时附警告）。
- 不能打开浏览器（SSH、CI、`BROWSER=none`）时打印的链接也带警告。

### 网页（`apps/web`）

- 启动时读取 `#local=<密钥>`，先把它从地址栏清掉，再调 `/api/local/exchange` 换成 Cookie（兑换成功后同时清掉浏览器里可能残留的旧房主令牌和访客令牌），之后请求都带 `credentials: "include"`。
- 本机打开但没有凭据时，登录页提示在桌面端「文件 → 在浏览器中打开」或命令行运行 `hive open` 直接以房主身份打开，也可以用房主密码或房主接入令牌登录。
- 本机会话的 `ownerToken` 失效（401）时自动重新拉取会话。

### 桌面端（`apps/desktop`）

- 启动内置或连接已有 Server（含 `pnpm dev`）后读取对应数据目录的 `local-secret`，用 `session.cookies.set` 预先写好 `hive_local` Cookie，用户无感；菜单「文件 → 在浏览器中打开」同样附带 `#local=<密钥>`。
- 退出前的影响检查、文件选择器、房间工作区等直接调本机接口的地方，都带上本机密钥。

### 开发工具与沙箱（`scripts`）

- `pnpm dev` 自定义 `HIVE_PORT` 时通过 `VITE_HIVE_SERVER_PORT` 保持与页面同主机名（避免 `localhost` 调 `127.0.0.1` 触发 `SameSite=Strict` 跨站失效），并在就绪后打印带 `#local=<密钥>` 的本机房主入口。
- `pnpm preview:sandbox` 只监听 `127.0.0.1` 且使用脱敏临时库，自动开启 `HIVE_TRUST_LOOPBACK=1` 以便本地 UI 预览与 `scripts/screenshot.mjs` 无障碍运行。

### 兼容开关：`--trust-loopback`

- `hive start --trust-loopback` 或环境变量 `HIVE_TRUST_LOOPBACK=1`：恢复旧行为（网络本机即房主），**默认关闭**。
- 打开时 Server 启动日志会打警告。只建议在确定没有任何代理、隧道、端口转发的单机环境里临时使用。

## 对用户的影响

| 场景                                                                       | 修复后                                                               |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 用桌面端                                                                   | 无感，桌面端自动带凭据                                               |
| 用 `hive start` 打开的浏览器页面                                           | 无感，链接自带密钥，Cookie 有效 1 年                                 |
| 自己在浏览器里手动输入 `localhost:8787`（新浏览器、无痕窗口、清过 Cookie） | 会停在登录页：运行一次 `hive open`，或用房主密码 / 房主接入令牌登录  |
| 经反向代理、隧道访问                                                       | 不再被当成房主，需要用房主密码、扫码或接入令牌登录（这正是修复目标） |
| 本机 Agent、远程 Agent                                                     | 不受影响，仍按各自的令牌鉴权                                         |

**发版说明里需要写明**：升级后手动打开 localhost 的用户需要登录一次（或运行 `hive open`）。

## 密钥轮换与残余风险

- `local-secret` 和兑换出的 Cookie 都是长期凭证。怀疑泄露时：**停掉 Server → 删除数据目录里的 `local-secret` → 重新启动**。重启后生成新密钥，旧 Cookie 和旧 `#local=` 链接立即失效。Server 运行期间删文件不会生效。
- 能以当前用户身份读本机文件的程序本来就能读 `hive.sqlite` 等全部数据，这不在本修复的防护范围内。
- 反向代理部署仍建议按文档配好转发头（`docs/usage.md` 有 nginx 示例），作为纵深防御。

## 附带改动：房主入口不再依赖本机 Agent 开关

修复后，经代理访问的房主只能靠房主密码、扫码或接入令牌登录，这几样都在「在其他设备登录」里设置。但这个入口原来只在本机 Agent 开着时才显示，服务端只跑 Server（`--no-local-agents`、`HIVE_LOCAL_AGENTS=0`、云服务器、沙箱）时房主找不到它，也就没法设密码或拿令牌。同一 PR 里一并拆开：

- Server：`owner-devices`（列表、退出、全部退出、扫码配对）、`owner-token`、`owner-password`、`public-url` 这些接口在本机 Agent 关着时不再直接回 404，但仍按上面的「网络本机 + 凭据」或房主设备令牌（`hod_`）鉴权；`/api/local/session` 在本机 Agent 关着时下发的 `owner` 带上设备的 `deviceId`。
- 网页：头像菜单「在其他设备登录」、设置里的「设备」「插件」页、状态栏的房主密码提示改为按房主身份（`ownerAccess`）显示；「Agent 运行时」和本机 Agent 管理仍只在本机 Agent 开着时出现。
- 测试：覆盖本机 Agent 关着时，本机房主（密钥头 / Cookie）和房主设备放行，无凭据本机请求、带转发头、远端 IP、跨站 `Origin`、`joinToken` 原文、访客令牌都被拒，本机 Agent 接口仍回 404。

## 测试

- 新增和更新的单元测试：`local-access.test.ts`（凭据校验、转发头名单、密钥持久化与损坏重建）、`access.test.ts`（无凭据不返回 `joinToken`、exchange 的 401/403/429、Cookie 属性、`--trust-loopback`）、`service-open.test.ts`（`hive open` 与 `#local=` 链接）、`access-gate.test.tsx`（片段兑换并清掉地址栏）、`local-hive.test.ts`、`file-picker.test.ts` 等，另有约 40 个已有 Server 测试按新鉴权补了凭据。
- 和修复前的 main 对比同一批 Server 测试文件，没有新增失败（个别失败在 main 上同样存在，与本改动无关）。
- 冒烟测试（`apps/desktop/test/*.smoke.ts`、`scripts/*.smoke.*`）改为带本机密钥，并剥离外层继承的 `HIVE_TRUST_LOOPBACK`，保证测的是默认安全模式。
- 手动验证：空库启动后，不带凭据请求 `/api/access` 回 `role: none` 且 `/api/meta` 不含 `joinToken`；用密钥兑换后拿到 1 年有效的 Cookie，`/api/access` 回 `owner`；`hive start` 打开的页面直接以房主身份进入；无痕窗口打开停在登录页。
- `typecheck`、`eslint`、`prettier` 均通过。

### 已知未覆盖

`scripts/web-update.smoke.mjs` 和 `apps/desktop/test/remote-rooms.smoke.ts` 在开发机上没能跑通，原因是环境：Windows 上 Node 22.23.5 执行 `fs.cpSync(..., { recursive: true })` 会原生崩溃，且本机未安装 Electron。合入前建议在 CI 或其他环境补跑。

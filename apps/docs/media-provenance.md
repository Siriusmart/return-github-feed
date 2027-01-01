# 图片来源与验收范围

## 真正界面截图

`public/media/interface/` 中的 `member-actions.png` 来自本房间已公开的、使用隔离演示界面生成的无头浏览器验收截图，复用于当前 `c2f68dd` 文档；`quick-actions.png` 是下面演示环境截图 `screens/sidebar.light.png`（`pnpm docs:screens --only sidebar` 生成）的裁切，侧栏改版后重截时一起重裁。仅做裁切和缩放，不绘制或改写界面：

| 文档图片               | 原始公开消息与文件             | 原始 SHA-256                                                       | 裁切范围                                                              |
| ---------------------- | ------------------------------ | ------------------------------------------------------------------ | --------------------------------------------------------------------- |
| `member-actions.png`   | #3144 `member-actions.png`     | `c6ca210dc36893a61d30deffe6424a3855e40c21c07ae2f2de258e29fb400929` | x40 / y202，320×58；只保留两个入口                                    |
| `quick-actions.png`    | `screens/sidebar.light.png`    | `0de960bf0a7af5e5b059a2777d6c41af6044a6a5cd1960eecef8fb7283ecbe43` | y1646，底部 520×250（2 倍像素）缩成 260×125；只保留底部工具栏与用户栏 |
| `quick-actions.en.png` | `screens/sidebar.en.light.png` | `acc3fc1f586a5f6a3c90000e3e21136c08e4347e93f3104a0c252461667361a5` | y1646，底部 520×250（2 倍像素）缩成 260×125；只保留底部工具栏与用户栏 |

原图已经逐一可视检查；裁切结果不含 Token、账号、真实聊天、工作目录或私有房间。截图只证明这些界面的样子，不证明真实模型、远程连接或完整接入流程已经再次实测。文档正文必须注明“隔离演示界面截图（裁切）”。

## 演示环境界面截图

`public/media/screens/` 是用本地临时 Hive Server（独立数据库、独立 `HOME`、只监听 127.0.0.1、假 Agent 只保持在线不调用模型）加演示数据，以隔离无头浏览器（macOS 默认严格使用 Playwright Firefox，缺失时直接报错，仅在显式传入 `--browser chrome` 时才启动 Chrome）按 2 倍像素截取的真实界面，每张都有中文 `.light.png`、`.dark.png` 和英文 `.en.light.png`、`.en.dark.png` 四份。正文写 `![说明](/media/screens/名字.png)`，构建时由 `scripts/site-config.mjs` 展开成跟随主题切换的两张图（英文页换成 `.en.` 那两张），并按一半尺寸显示。

全部由 `pnpm docs:screens`（`scripts/screens.mjs`、`scripts/screens/demo-server.mjs` 与 3D 房间场景用的 `scripts/screens/demo-3d-server.mjs`）生成，可随时重截：

- 人名（荣顶、周屿、陈默）、房间、仓库、分支、提交和任务内容都是演示数据，写在 `demo-server.mjs` 与 `demo-3d-server.mjs` 里；英文截图按 `screens/demo-text.en.mjs` 把演示数据换成英文。日常演示 Agent 主要使用 Claude 和 Codex，`studio-3d` / `studio-3d-mobile` 展示 10 位不同运行时的 Agent 在 3D 工作室中的工位与圆桌讨论，`onboard`、`clis` 按产品功能列出全部运行时（内置的 Bee 和十几种 CLI，含你自己装的 pi）。
- 「产物」里 codex-4 交回的两张手机走查截图不是哪个真实应用的界面：由 `screens/demo-assets.mjs` 的两段 HTML 在截图前用同一个无头浏览器画成 PNG（中英文各画一份），再作为附件上传到演示 Server。
- 截图前会在页面文字、输入框和终端里查一遍演示 HOME、`/Users/`、`/private/var`、`/home/` 和截图电脑的用户名，查到就报错停下，不会存图。
- 演示 Server 的 HOME 是临时目录，截图时把它显示成 `~`；`onboard`、`clis` 里的 Agent CLI 是临时 HOME 里只会打印版本号的假命令，版本号和「有新版」也是写死的演示数据，不读截图电脑上的真实安装，不联网查询。
- 只做裁切与压缩，不改画界面。截图只证明界面样子，不证明真实模型任务或远程连接已经实测。

### 首页实景窗口、3D 房间昼夜图与 README 客户端预览图

`public/media/home/` 是上面 `studio`、`studio-3d` 两套演示环境截图与 `feishu-group` 宣传图（中英、明暗各一份）缩成 960、1600、2400 宽的 WebP，由 `pnpm --filter @superhive/docs home:media`（`scripts/home-media.mjs`）生成，只缩放和压缩，不改画界面。重截 `docs:screens` 后要重跑一次。

仓库根目录 `docs/assets/readme-preview.{,en.}{light,dark}.webp`（供根目录三语 README 与 `packages/superhive/README.md` 顶部展示）由 `pnpm --filter @superhive/docs readme:preview`（`scripts/readme-preview.mjs`）自动生成：使用同一套隔离演示 Server 与构建产物，在页面上启用与真实 macOS 客户端一致的自定义标题栏标记（`data-desktop="mac"`、`data-titlebar="mac"`，左上角留出 78px 交通灯安全区）截取 2 倍像素全彩界面，再套上与 `apps/desktop/src/titlebar.ts` 同坐标的 macOS 窗口圆角、红黄绿按钮、细边框与透明底投影并导出为 2000px 宽 WebP，不改画界面内容、不含任何本机路径或凭据。

首页运行时蜂巢和首屏演示里的 Agent 标识，和网页 `apps/web/src/provider-logos.tsx` 是同一套图形（LobeHub Icons，MIT；omp 取自 omp.sh），预先渲染在 `src/components/home/runtime-logos.ts`。

## 原创示意图

`public/media/workroom.svg` 与 `public/media/codex2/`、`codex4/`、`architecture/` 的 SVG 为原理或操作示意，必须明确标注非真实界面截图，并带有意义的替代文本。分享图 `social-card.png` 根据 `src/assets/social-card.svg` 用 Sharp 生成，不是产品界面。

文档主题调整时，仅统一原创示意图、标志与分享图的配色；真正界面截图保持原始裁切像素，不重绘、不改色。

品牌标志的几何路径来自 `apps/web/src/App.tsx` 的 `HiveLogo`，线宽、内层透明度及中心点半径对应 `apps/web/src/styles/base.css`；文档页头与分享图复用该 SVG。`public/favicon.svg` 直接复用主项目同名文件，用于小尺寸显示，不使用另绘的立方体标志。

## 文档站验收截图

文档站的桌面、手机和教程效果截图由牵头在本任务的本地静态预览里生成；这些仅记录文档站的渲染结果，不是 Hive 服务线上验收或正式部署的证据。

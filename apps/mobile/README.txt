SuperHive Mobile · iOS / Android

开发环境

本目录是 pnpm 工作区里的 Expo 应用。使用仓库指定的 pnpm 和 Node.js 24。
在仓库根目录安装依赖并构建协议。手机端复用协议包中的 HTTP 数据结构。

  pnpm install --frozen-lockfile
  pnpm -C packages/protocol build
  pnpm -C apps/mobile start

使用与项目 SDK 匹配的 Expo Go 打开开发服务，或在配置好 Xcode 和 Android SDK 的开发机上运行本地原生构建。
以下两条命令按平台选一条。原生工程由 Expo 生成，应用配置和权限在 app.json 中维护。

  pnpm -C apps/mobile ios
  pnpm -C apps/mobile android

连接自己的测试服务器

1. 运行同一版本的 SuperHive Server 和网页端。在电脑本机打开「偏好设置 → 设备」。
   先保存手机可达、证书受信任的 HTTPS 对外地址。地址须为站点根路径。
   只在已配置的可信网络使用，不要把本机管理入口对外开放。
2. 在「手机配对」里选一个或多个房间和对应署名，最多 12 个房间。
   默认只读。勾选操作权限后，手机可以以该房主身份派活、回答和停止任务。
   Agent 执行这些任务时可能操作电脑和其他房间，只给自己的手机开放。
3. 点「生成手机配对码」，保持面板展开。打开 App 扫描或粘贴配对码，核对地址后点「连接」。
   配对码 5 分钟内只能使用一次。开发服务和网页房主登录的二维码都不能用于 App 配对。
4. 在「我的」中退出，或在电脑「手机配对」里找到设备并点「断开」。
   手机上使用系统安全存储。会话闲置 7 天或满 30 天需要重新配对。
   浏览器调试版只在内存中保留登录状态，需同源环境或测试代理。

验证

  pnpm typecheck
  pnpm -C apps/mobile test
  pnpm -C apps/server exec vitest run src/mobile.test.ts
  pnpm -C apps/web exec vitest run src/mobile-devices.test.tsx
  pnpm -C apps/mobile run export

导出命令生成双端 JavaScript 字节码、资源及网页预览。签名安装、相机权限、
系统安全存储、相册、分享和前后台切换需在两端单独验收。

联调时先用只读配对确认授权范围，再用允许操作的配对测试跨房间提问、发图和派活。
在电脑回答原题后，手机应更新状态。测试断线、撤销和重新连接时，确认不会自动重发消息。
应用在前台每 5 秒同步，断线后逐步延长重试间隔，最长 60 秒。
当前版本不提供后台推送、网络中继或系统审批。

与桌面端保持一致

浅色和深色主题使用桌面端的配色。palette.test.ts 对照 apps/web/src/styles/tokens.css
检查背景、主按钮、待答问题和状态色。同名房间的完整编号独立换行，筛选后也保留。

手机只从服务器读取授权房间的内置头像标识。图形来自 apps/web/src/provider-logos.tsx，
来源和许可见该文件。更新桌面头像后，从仓库根目录重新生成手机的离线图标。

  pnpm -C apps/server exec tsx --tsconfig ../web/tsconfig.json ../mobile/scripts/sync-logos.mts

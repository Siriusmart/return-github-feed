/* global window, location, URLSearchParams, setInterval, clearInterval, setTimeout */
// 截图用的测试替身：假装页面开在桌面客户端里，右下角显示应用内更新的进度卡片。
//   pnpm screenshot --url "$SANDBOX_URL/?update=downloading" --init-script scripts/fixtures/desktop-update.js
// ?update= 选状态：
//   connecting（刚开始，还没收到数据）、downloading（下到 31%，带速度）、
//   auto-downloading（后台自动下载中：默认静默不弹卡片，点入口展开）、
//   auto-ready（后台自动下载完成，温和弹出「重启以更新」）、
//   auto-failed-proxy（后台自动下载连不上代理：不弹红卡片，点入口弹窗看原因）、
//   stalled（下到 31% 网络卡住了，速度降到 0、正在重试）、verifying（Mac 校验中）、
//   installing（Windows 在装，不能取消）、ready（下好了）、failed-proxy（连不上手动代理）、
//   failed-socks（SOCKS 代理带账号密码）、failed-network（跟随系统时下载失败）、
//   fallback（Windows 自己下载没走通，改用系统自带的下载方式，配 platform=win32）、
//   failed-fallback（改用系统自带的方式也没成功）、
//   waiting（等 2 个 Agent 做完再重启）、idle（还没开始，点入口看弹窗）
// ?mode=auto|prompt|off 指定初始自动更新模式（默认 auto）；?readonly=1 模拟从下载/dmg 打开（canAutoDownload=false）。
// ?platform=win32 按 Windows 显示（默认 darwin）；截动效时截图脚本加 --motion；
// ?live=1 进度自己往前走，走到头进入校验、再到下好（录屏用）。点「取消」会回到「有新版本」。
// ?check= 选状态栏「检查更新」的结果（不带 ?update= 时没有已知的新版、右下角没有卡片）：
//   rate-limited（被 GitHub 限流，6 分钟后能再查）、rate-limited-unknown（限流但 GitHub 没说几点）、
//   failed（没查成，跟随系统代理）、latest（已是最新）、available（有新版，默认）。
//   点检查更新：--action click:.status-connection --action "eval:[...document.querySelectorAll('.status-popover button')].find(b=>b.textContent.includes('检查更新')).click()"
(() => {
  const params = new URLSearchParams(location.search);
  const mode = params.get("update") ?? "downloading";
  const check = params.get("check");
  const rawUpdateMode = params.get("mode");
  let updateMode =
    rawUpdateMode === "auto" || rawUpdateMode === "prompt" || rawUpdateMode === "off"
      ? rawUpdateMode
      : "auto";
  const readonlyLocation = params.get("readonly") === "1";
  // 只截「检查更新」的提示时，没有已知的新版
  const known = !check || params.has("update");
  const platform = params.get("platform") ?? "darwin";
  const total = 156_400_000;
  const proxies = {
    manual: { source: "manual", url: "http://***:***@127.0.0.1:7890" },
    socks: { source: "manual", url: "socks5://***:***@127.0.0.1:7891", socksAuth: true },
    system: { source: "system" },
  };
  const states = {
    idle: { phase: "idle" },
    connecting: { phase: "downloading", received: 0, total, cancelable: true },
    downloading: {
      phase: "downloading",
      received: Math.round(total * 0.31),
      total,
      bytesPerSecond: 3_240_000,
      cancelable: true,
    },
    "auto-downloading": {
      phase: "downloading",
      received: Math.round(total * 0.31),
      total,
      bytesPerSecond: 3_240_000,
      cancelable: true,
      auto: true,
    },
    "auto-ready": { phase: "ready", auto: true },
    "auto-failed-proxy": {
      phase: "failed",
      reason: "proxy",
      proxy: proxies.manual,
      auto: true,
    },
    stalled: {
      phase: "downloading",
      received: Math.round(total * 0.31),
      total,
      bytesPerSecond: 0,
      cancelable: true,
      stalled: true,
    },
    verifying: { phase: "verifying", cancelable: true },
    installing: { phase: "verifying", cancelable: false },
    fallback: { phase: "downloading", received: 0, total: 0, cancelable: false, fallback: true },
    ready: { phase: "ready" },
    waiting: { phase: "ready" },
    "failed-proxy": { phase: "failed", reason: "proxy", proxy: proxies.manual },
    "failed-socks": { phase: "failed", reason: "proxy", proxy: proxies.socks },
    "failed-network": { phase: "failed", reason: "network", proxy: proxies.system },
    "failed-fallback": { phase: "failed", reason: "proxy", proxy: proxies.manual, fallback: true },
  };
  let state = states[mode] ?? states.downloading;
  const listeners = new Set();
  const settingsListeners = new Set();
  const settingsSnapshot = () => ({
    supported: true,
    mode: updateMode,
    canAutoDownload: !readonlyLocation,
    ...(readonlyLocation ? { autoDownloadReason: "translocated" } : {}),
  });
  const snapshot = () => ({
    version: "0.6.1",
    currentVersion: "0.6.0",
    publishedAt: "2026-12-01T06:00:00Z",
    notes: [
      "桌面端更新能取消、走底栏代理 / Desktop updates can be canceled and follow the proxy setting",
      "进度条重做 / New progress bar",
    ],
    assetName:
      platform === "win32" ? "SuperHive-0.6.1-win-x64-Setup.exe" : "SuperHive-0.6.1-arm64.dmg",
    assetSize: 160_000_000,
    install: {
      available: true,
      size: total,
      state,
      ...(mode === "waiting"
        ? { restart: { phase: "waiting", agents: ["rd-claude", "rd-codex"] } }
        : {}),
    },
  });
  const push = (next) => {
    state = next;
    for (const listener of listeners) listener(snapshot());
  };
  let timer;
  const run = () => {
    clearInterval(timer);
    let received = state.phase === "downloading" ? state.received : 0;
    push({ phase: "downloading", received, total, cancelable: true });
    timer = setInterval(() => {
      received = Math.min(total, received + 1_800_000);
      if (received < total) {
        push({
          phase: "downloading",
          received,
          total,
          bytesPerSecond: 3_100_000 + Math.round(Math.random() * 400_000),
          cancelable: true,
        });
        return;
      }
      clearInterval(timer);
      push({ phase: "verifying", cancelable: platform !== "win32" });
      setTimeout(() => push({ phase: "ready" }), 2_500);
    }, 120);
  };
  const noop = () => () => undefined;
  window.superhiveDesktop = Object.freeze({
    version: 1,
    platform,
    terminal: {
      create: async () => ({ id: "t", shell: "zsh", cwd: "/" }),
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
      onData: noop,
      onExit: noop,
      onNewRequest: noop,
    },
    updates: {
      get: async () => (known ? snapshot() : null),
      open: async () => true,
      dismiss: async () => true,
      install: async () => {
        run();
        return true;
      },
      cancel: async () => {
        clearInterval(timer);
        push({ phase: "idle" });
        return true;
      },
      restart: async () => ({ status: "restarting" }),
      cancelRestart: async () => true,
      checkNow: async () => {
        const currentVersion = known ? "0.6.0" : "0.6.1";
        const system = { source: "system" };
        switch (check) {
          case "rate-limited":
            return {
              status: "failed",
              currentVersion,
              reason: "rate-limited",
              retryAt: Date.now() + 6 * 60_000,
              proxy: system,
            };
          case "rate-limited-unknown":
            return { status: "failed", currentVersion, reason: "rate-limited", proxy: system };
          case "failed":
            return { status: "failed", currentVersion, proxy: system };
          case "latest":
            return { status: "latest", currentVersion };
          default:
            return { status: "available", currentVersion };
        }
      },
      getSettings: async () => settingsSnapshot(),
      setMode: async (next) => {
        if (next === "auto" || next === "prompt" || next === "off") updateMode = next;
        const current = settingsSnapshot();
        for (const listener of settingsListeners) listener(current);
        return current;
      },
      onSettingsChange: (listener) => {
        settingsListeners.add(listener);
        return () => settingsListeners.delete(listener);
      },
      onChange: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  });
  if (params.get("live") === "1") setTimeout(run, 600);
})();

import en from "./i18n/en.json";

export type LoadingPhase = "starting" | "connecting" | "joining" | "messages";
export type LoadingStatus = { phase: LoadingPhase; error?: string; retrying?: boolean };

export const LOADING_SLOW_MS = 4_000;
export const LOADING_COPY_MIN_MS = 1_500;

const titles: Record<LoadingPhase, string> = {
  starting: "打开蜂巢",
  connecting: "连接 Hive",
  joining: "准备房间",
  messages: "载入房间消息",
};
const hints: Record<LoadingPhase, string[]> = {
  starting: ["正在载入页面…", "马上就好…"],
  connecting: ["正在连接服务器…", "马上就好…"],
  joining: ["正在进入房间…", "正在读取房间成员…"],
  messages: ["正在载入最近的消息…", "马上就好…"],
};
const slowHints: Record<LoadingPhase, string> = {
  starting: "网页资源还在载入，请检查网络或重新加载。",
  connecting: "正在等待 Hive Server 响应，请确认服务已启动、网络可用。",
  joining: "正在建立房间连接，请检查网络；连接中断后会自动重试。",
  messages: "已连接，正在等待房间消息；暂时还没有收到消息快照。",
};

function translate(source: string, doc: Document): string {
  return doc.documentElement.lang === "en"
    ? ((en as Record<string, string>)[source] ?? source)
    : source;
}

export function mountLoadingStatus(root: HTMLElement, initial: LoadingStatus, elapsedMs = 0) {
  const doc = root.ownerDocument;
  const title = root.querySelector<HTMLElement>("[data-loading-title]")!;
  const hint = root.querySelector<HTMLElement>("[data-loading-hint]")!;
  const help = root.querySelector<HTMLElement>("[data-loading-help]")!;
  const reload = help.querySelector<HTMLAnchorElement>("a")!;
  const startedAt = Date.now() - elapsedMs;
  const choices = new Map<LoadingPhase, string>();
  let status = initial;
  let shownPhase = initial.phase;
  let hintChangedAt = Date.now();
  let copyTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  root.dataset.managed = "true";
  root.querySelector("[data-loading-fallback]")?.remove();
  reload.href = doc.defaultView?.location.href ?? "";
  const onReload = (event: MouseEvent) => {
    event.preventDefault();
    doc.defaultView?.location.reload();
  };
  reload.addEventListener("click", onReload);
  const render = () => {
    if (stopped) return;
    const slow = Date.now() - startedAt >= LOADING_SLOW_MS;
    root.dataset.failed = String(Boolean(status.error));
    // 桌面端平时隐藏网页自带的 #boot-splash；只有入口模块阶段加载失败或超时才露出兜底，
    // 避免 React 挂载后被房间连接状态误触叠加。
    if (status.phase === "starting" && (Boolean(status.error) || slow)) {
      root.dataset.bootFallback = "true";
    } else {
      delete root.dataset.bootFallback;
    }
    title.textContent = translate(
      status.error
        ? status.retrying
          ? "连接中断，正在重试"
          : "暂时无法载入 Hive"
        : titles[status.phase],
      doc,
    );
    help.hidden = !slow && !status.error;
    reload.textContent = translate("重新加载", doc);
    if (status.error || slow) {
      hint.textContent = status.error ?? translate(slowHints[status.phase], doc);
      hintChangedAt = Date.now();
      return;
    }
    if (shownPhase !== status.phase) {
      const wait = LOADING_COPY_MIN_MS - (Date.now() - hintChangedAt);
      if (wait > 0) {
        clearTimeout(copyTimer);
        copyTimer = setTimeout(render, wait);
        return;
      }
      shownPhase = status.phase;
      hintChangedAt = Date.now();
    }
    if (!choices.has(shownPhase)) {
      const options = hints[shownPhase];
      choices.set(shownPhase, options[Math.floor(Math.random() * options.length)]!);
    }
    hint.textContent = translate(choices.get(shownPhase)!, doc);
  };
  render();
  const slowTimer = setTimeout(render, Math.max(0, LOADING_SLOW_MS - elapsedMs));
  return {
    update(next: LoadingStatus) {
      status = next;
      render();
    },
    destroy() {
      stopped = true;
      clearTimeout(copyTimer);
      clearTimeout(slowTimer);
      reload.removeEventListener("click", onReload);
    },
  };
}

let bootStatus: LoadingStatus = { phase: "starting" };
let bootController: ReturnType<typeof mountLoadingStatus> | undefined;

export function startBootLoadingStatus(doc: Document = document): void {
  const root = doc.getElementById("boot-splash");
  if (root && !root.classList.contains("is-leaving") && !bootController)
    bootController = mountLoadingStatus(root, bootStatus, doc.defaultView?.performance.now() ?? 0);
}

export function updateBootLoadingStatus(status: LoadingStatus): void {
  bootStatus = status;
  bootController?.update(status);
}

export function failBootLoadingStatus(doc: Document = document): void {
  updateBootLoadingStatus({
    phase: "starting",
    error: translate("网页资源加载失败或超时，请检查网络后重新加载。", doc),
  });
}

export function stopBootLoadingStatus(): void {
  bootController?.destroy();
  bootController = undefined;
  bootStatus = { phase: "starting" };
}

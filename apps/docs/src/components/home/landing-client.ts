// 首页的交互：顶部进度条、右侧分段刻度、逐字上色、流程分段点亮、实景窗口的可交互演示、复制命令。
// 所有滚动效果共用一个 rAF 节流的 scroll 处理；减少动态效果时只保留圆点高亮、进度条和点击类交互。

const root = document.querySelector<HTMLElement>("[data-hl]");
if (root) init(root);

function init(root: HTMLElement) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
  const bar = root.querySelector<HTMLElement>("[data-hl-progress]");
  const statement = root.querySelector<HTMLElement>("[data-hl-statement]");
  const stagesSection = root.querySelector<HTMLElement>("[data-hl-stages]");
  const stages = [...root.querySelectorAll<HTMLElement>("[data-hl-stage]")];
  const windowEl = root.querySelector<HTMLElement>("[data-hl-window]");
  const apiary = root.querySelector<HTMLElement>(".hl-apiary");

  let litStages = -1;

  /** 元素滚过视口的进度：顶边到达视口某处为 0，底边离开为 1 */
  const progressOf = (element: HTMLElement, start = 0.85, end = 0.35) => {
    const rect = element.getBoundingClientRect();
    const viewport = window.innerHeight;
    const from = viewport * start;
    const to = viewport * end - rect.height;
    return Math.min(1, Math.max(0, (from - rect.top) / (from - to)));
  };

  const update = () => {
    const doc = document.documentElement;
    const max = doc.scrollHeight - window.innerHeight;
    if (bar) bar.style.transform = `scaleX(${max > 0 ? Math.min(1, window.scrollY / max) : 0})`;

    if (reduce.matches) {
      if (litStages !== stages.length) {
        stages.forEach((stage) => stage.classList.add("is-on"));
        litStages = stages.length;
      }
      windowEl?.style.removeProperty("--tilt");
      return;
    }

    if (stagesSection && stages.length) {
      const p = progressOf(stagesSection, 0.8, 0.55);
      const count = Math.min(
        stages.length,
        Math.floor(p * (stages.length + 0.5)) + (p > 0 ? 1 : 0),
      );
      if (count !== litStages) {
        stages.forEach((stage, index) => stage.classList.toggle("is-on", index < count));
        stagesSection.style.setProperty(
          "--lit",
          String(Math.max(0, count - 1) / (stages.length - 1)),
        );
        litStages = count;
      }
    }

    // 按演示窗口进入视口的距离逐渐回正。
    const windowTop = windowEl?.getBoundingClientRect().top ?? 0;
    const tilt = Math.max(0, Math.min(1, (1 - windowTop / window.innerHeight) / 0.8));
    const drift = statement ? progressOf(statement, 1, 0) : 0;
    windowEl?.style.setProperty("--tilt", tilt.toFixed(3));
    statement?.style.setProperty("--drift", `${(drift * 98).toFixed(1)}px`);
  };

  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      update();
    });
  };
  window.addEventListener("scroll", schedule, { passive: true });
  window.addEventListener("resize", schedule);
  reduce.addEventListener("change", () => {
    litStages = -1;
    schedule();
  });
  root.classList.add("is-ready");
  update();

  // 一句话：进入视口约三成后按时间逐字上色（样式里按 --i 错开），不跟滚动绑定，滚多快都不会卡着灰字
  if (statement) {
    if (reduce.matches || !("IntersectionObserver" in window)) statement.classList.add("is-lit");
    else {
      const lit = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return;
          statement.classList.add("is-lit");
          lit.disconnect();
        },
        { threshold: 0.35 },
      );
      lit.observe(statement);
    }
  }

  if ("IntersectionObserver" in window) {
    // 以区块进入屏幕为起点，入场时长与滚轮速度无关。完全离开后再滚回来可以重播。
    const entrance = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          // 慢滚时，等蜂巢露出约四分之一再拼合。已拼好的蜂巢滑出时不回退。
          if (
            entry.target === apiary &&
            entry.isIntersecting &&
            entry.intersectionRatio < 0.25 &&
            entry.boundingClientRect.height < window.innerHeight * 3
          )
            continue;
          entry.target.classList.toggle("hl-in-view", entry.isIntersecting);
        }
      },
      { threshold: [0, 0.25] },
    );
    root
      .querySelectorAll(
        ".hl-title, .hl-streams, .hl-h2, .hl-apiary, .hl-tier, .hl-ask, .hl-channels, .hl-step, .hl-links, .hl-tools-grid",
      )
      .forEach((item) => entrance.observe(item));
    apiary?.classList.add("hl-observed");
    setupRail(root);
    // 实景演示依赖可见性检测，缺少该 API 时保留静态窗口。
    setupDemo(root);
  }

  setupSceneSwitch(root);
  setupCopy(root);
  setupSwipe(root);
}

// 右侧刻度：哪一段占据视口中线就点亮哪一个
function setupRail(root: HTMLElement) {
  const dots = new Map(
    [...root.querySelectorAll<HTMLAnchorElement>("[data-hl-dot]")].map((dot) => [
      dot.dataset.hlDot!,
      dot,
    ]),
  );
  const visible = new Set<string>();
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target.id);
        else visible.delete(entry.target.id);
      }
      const current = [...dots.keys()].find((id) => visible.has(id));
      dots.forEach((dot, id) => {
        if (id === current) dot.setAttribute("aria-current", "true");
        else dot.removeAttribute("aria-current");
      });
      root.classList.toggle("has-section", Boolean(current));
    },
    { rootMargin: "-50% 0px -50% 0px" },
  );
  dots.forEach((_, id) => {
    const section = document.getElementById(id);
    if (section) observer.observe(section);
  });
}

/**
 * 首屏窗口：大屏上（和演示 CSS 里隐藏它的断点一致）等页面空闲再加载可交互演示，盖在截图上。
 * 省流量模式或加载失败时就留着截图。
 */
function setupDemo(root: HTMLElement) {
  const host = root.querySelector<HTMLElement>("[data-hl-demo]");
  const hint = root.querySelector<HTMLElement>("[data-hl-demo-hint]");
  if (!host) return;
  const wide = window.matchMedia("(min-width: 64.01rem)");
  const saveData = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
    ?.saveData;
  if (saveData) return;
  let started = false;
  const start = () => {
    if (started || !wide.matches) return;
    started = true;
    const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 200));
    idle(() => {
      import("./hero-demo")
        .then(({ mountDemo }) => {
          mountDemo(host, host.dataset.hlDemo === "en" ? "en" : "zh-CN");
          host.closest("[data-hl-window]")?.classList.add("is-live");
          if (hint) hint.hidden = false;
        })
        .catch(() => {
          // 演示没加载出来就留着截图
        });
    });
  };
  if (document.readyState === "complete") start();
  else window.addEventListener("load", start, { once: true });
  wide.addEventListener("change", start);
}

/** 3D 房间昼夜场景切换：默认跟随页面主题，点击按钮可原地切换日间 / 夜间工作室 */
function setupSceneSwitch(root: HTMLElement) {
  const stage = root.querySelector<HTMLElement>("[data-hl-scene-stage]");
  const switcher = root.querySelector<HTMLElement>("[data-hl-scene-switch]");
  if (!stage || !switcher) return;
  const buttons = [...switcher.querySelectorAll<HTMLButtonElement>("[data-hl-scene]")];
  let manual = false;
  const currentTheme = () =>
    document.documentElement.dataset.theme === "light" ? "light" : "dark";
  const apply = (mode: "light" | "dark", explicit: boolean) => {
    if (explicit) stage.dataset.scene = mode;
    else delete stage.dataset.scene;
    buttons.forEach((btn) =>
      btn.setAttribute("aria-pressed", String(btn.dataset.hlScene === mode)),
    );
  };
  apply(currentTheme(), false);
  buttons.forEach((btn) =>
    btn.addEventListener("click", () => {
      manual = true;
      apply(btn.dataset.hlScene === "light" ? "light" : "dark", true);
    }),
  );
  new MutationObserver(() => {
    if (!manual) apply(currentTheme(), false);
  }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}

function setupCopy(root: HTMLElement) {
  root.querySelectorAll<HTMLButtonElement>("[data-copy]").forEach((button) => {
    const label = button.textContent!.trim();
    let timer = 0;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.copy!);
        button.textContent = button.dataset.copied!;
        button.classList.add("is-copied");
        clearTimeout(timer);
        timer = window.setTimeout(() => {
          button.textContent = label;
          button.classList.remove("is-copied");
        }, 1600);
      } catch {
        // 剪贴板不可用（非安全上下文等）时什么都不做，命令本身可以手动选中
      }
    });
  });
}

/**
 * 窄屏上左右滑着看的图（飞书群宣传图）：没滑到头时右边缘淡出，提示后面还有；滑到头就不淡了。
 * 宽屏上图不滚动，scrollWidth 等于 clientWidth，直接算滑到头
 */
function setupSwipe(root: HTMLElement) {
  root.querySelectorAll<HTMLElement>("[data-hl-swipe]").forEach((strip) => {
    const update = () => {
      const end = strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 4;
      strip.toggleAttribute("data-end", end);
    };
    strip.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    update();
  });
}

import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";

const styles = readFileSync(new URL("../src/styles/custom.css", import.meta.url), "utf8");
const landing = readFileSync(
  new URL("../src/components/home/landing.css", import.meta.url),
  "utf8",
);
const demo = readFileSync(new URL("../src/components/home/hero-demo.css", import.meta.url), "utf8");

function declarations(selector, source = styles) {
  const offset = source.indexOf(`${selector} {`);
  assert.notEqual(offset, -1, selector);
  return source.slice(offset, source.indexOf("}", offset));
}

test("documentation themes use graphite, paper and legible honey accents", () => {
  const themes = [
    {
      selector: ":root",
      colors: {
        "--sl-color-bg": "#171816",
        "--sl-color-bg-sidebar": "#1d1e1b",
        "--sl-color-white": "#f4f4f0",
        "--sl-color-accent": "#efbb59",
        "--docs-honey": "#f2b947",
        "--docs-ink": "#1c1d1a",
        "--docs-button-bg": "var(--sl-color-white)",
        "--docs-button-text": "var(--docs-ink)",
      },
    },
    {
      selector: ':root[data-theme="light"]',
      colors: {
        "--sl-color-bg": "#fbfbf9",
        "--sl-color-bg-sidebar": "#f6f6f2",
        "--sl-color-white": "var(--docs-ink)",
        "--sl-color-accent": "#805200",
        "--docs-button-bg": "var(--docs-ink)",
        "--docs-button-text": "#ffffff",
      },
    },
  ];
  for (const { selector, colors } of themes) {
    const theme = declarations(selector);
    for (const [property, color] of Object.entries(colors)) {
      assert.ok(theme.includes(`${property}: ${color};`), `${selector} ${property}`);
    }
  }
});

test("primary actions, navigation and keyboard focus use semantic theme colors", () => {
  const primary = declarations(".hl-btn-primary", landing);
  assert.ok(primary.includes("color: var(--hl-btn-text)"));
  assert.ok(primary.includes("background: var(--hl-btn-bg)"));
  const marker = declarations(
    ':is(a[href], button, summary, select, [tabindex="0"]):focus-visible:not(img)',
  );
  assert.ok(marker.includes("linear-gradient(currentColor 0 0)"));
  assert.ok(marker.includes("background-position: center bottom"));
  assert.ok(
    declarations(".sl-markdown-content img.zoomable:focus-visible").includes(
      "0 3px var(--sl-color-accent)",
    ),
  );
  assert.match(styles, /@media \(forced-colors: none\)\s*\{\s*:focus-visible,/);
  assert.match(styles, /\.pagefind-ui__result-nested\):focus-within\s*\{\s*outline: none/);
  assert.doesNotMatch(styles + landing, /--docs-focus-ring|outline: 2px solid/);
  assert.ok(
    declarations("#starlight__search input:focus").includes(
      "--pagefind-ui-border: var(--sl-color-gray-4)",
    ),
  );
  assert.ok(
    declarations('.sidebar-content a[aria-current="page"]').includes(
      "background-color: var(--sl-color-gray-5)",
    ),
  );
});

test("homepage and demo share the docs palette and respect reduced motion", () => {
  const shared = declarations(":root:has(.hl)", landing);
  const light = declarations(':root[data-theme="light"]:has(.hl)', landing);
  for (const [token, source] of Object.entries({
    "--hl-bg": "--sl-color-bg",
    "--hl-text": "--sl-color-white",
    "--hl-dim": "--sl-color-gray-3",
    "--hl-btn-bg": "--docs-button-bg",
    "--hl-c1": "--sl-color-accent",
  })) {
    assert.ok(shared.includes(`${token}: var(${source});`), token);
    assert.ok(!light.includes(`${token}:`), `light theme must inherit ${token}`);
  }
  assert.match(demo, /--accent: var\(--hl-c1\)/);
  assert.doesNotMatch(
    demo,
    /inset\s+[1-9]\d*px\s+0(?:px)?\b|border-(?:left|inline-start)(?:-width)?:\s*(?:[2-9]|\d{2,})px/,
  );
  assert.match(declarations(".sl-markdown-content .starlight-aside"), /border: 0/);
  assert.doesNotMatch(landing + demo, /--hl-(?:grad|glow)|conic-gradient/);
  assert.ok(declarations(".hl-core .hl-hex", landing).includes("fill: var(--docs-honey)"));
  assert.match(landing, /@media \(prefers-reduced-motion: reduce\)/);
  // 首页样式只挂在首页的根节点下，不改动正文页
  assert.doesNotMatch(landing, /^(?:body|html|:root)\s*\{/m);
  assert.doesNotMatch(styles, /--sl-color-text-accent\s*:/);
});

test("the demo reserves space above the choices for the answer hint, including its entrance", () => {
  const label = declarations(".hd-options > small", demo);
  assert.match(label, /min-height: 2rem/);
  assert.match(declarations(".hd-choices > .hd-dot", demo), /transform-origin: top right/);
  assert.match(declarations(".hd-choices .hd-tip", demo), /font-size: min\(1em, 0\.82rem\)/);
});

test("branding and illustrations no longer contain the retired teal palette", () => {
  function illustrations(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const path = new URL(entry.name, directory);
      return entry.isDirectory()
        ? illustrations(new URL(`${entry.name}/`, directory))
        : entry.name.endsWith(".svg")
          ? [path]
          : [];
    });
  }
  const mark = new URL("../src/assets/hive-mark.svg", import.meta.url);
  const favicon = new URL("../public/favicon.svg", import.meta.url);
  const images = [
    mark,
    favicon,
    new URL("../src/assets/social-card.svg", import.meta.url),
    new URL("../src/assets/social-card.en.svg", import.meta.url),
    ...illustrations(new URL("../public/media/", import.meta.url)),
  ];
  for (const image of images) {
    assert.doesNotMatch(readFileSync(image, "utf8"), /#(?:087e86|132c3b|e9f3f6|214c50)/i);
  }
});

test("the docs default to dark until the reader picks a theme, then follow the reader", () => {
  const provider = readFileSync(
    new URL("../src/components/ThemeProvider.astro", import.meta.url),
    "utf8",
  );
  const config = readFileSync(new URL("../astro.config.mjs", import.meta.url), "utf8");
  assert.ok(config.includes('ThemeProvider: "./src/components/ThemeProvider.astro"'));
  // head 里同步执行，绘制前就定好主题；用户选过（含跟随系统）就不再强制深色
  assert.ok(provider.includes("<script is:inline>"));
  assert.ok(provider.includes('"superhive.docs.theme-chosen"'));
  assert.match(
    provider,
    /if \(!chosen\(\) && root\.dataset\.theme !== "dark"\) root\.dataset\.theme = "dark"/,
  );
  assert.doesNotMatch(provider, /isHome/);
});

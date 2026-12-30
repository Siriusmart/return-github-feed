import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import test from "node:test";

/**
 * 官网滚动条样式统一收敛到 styles/custom.css（对齐 apps/web/src/styles/base.css）：
 * - 悬浮滚动条（overlay）：@layer scrollbars 给全站设 scrollbar-width: thin + 主题色，
 *   组件里的 scrollbar-width: none 不论权重都优先；
 * - 常驻滚动条（classic）：只用 ::-webkit-scrollbar 自绘细圆角透明轨；
 * - 其它样式表不许写局部 scrollbar-width（none 除外）、scrollbar-color 或非隐藏 ::-webkit-scrollbar，
 *   否则新版 Chrome 在 classic 下会以标准属性为准，击穿全站自绘细条。
 */
const SRC = path.resolve(import.meta.dirname, "..", "src");
const CUSTOM = path.join(SRC, "styles", "custom.css");
const HERO_DEMO = path.join(SRC, "components", "home", "hero-demo.css");

function cssFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    if (statSync(file).isDirectory()) return cssFiles(file);
    return name.endsWith(".css") ? [file] : [];
  });
}

function rules(css) {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: match[1].trim(),
    body: match[2].trim(),
  }));
}

test("其它样式表里没有零散的滚动条写法（隐藏滚动条除外）", () => {
  const offenders = [];
  for (const file of cssFiles(SRC)) {
    if (file === CUSTOM) continue;
    const text = readFileSync(file, "utf8");
    const rel = path.relative(SRC, file);
    for (const { selector, body } of rules(text)) {
      if (/::-webkit-scrollbar/.test(selector) && body.replace(/\s/g, "") !== "display:none;") {
        offenders.push(`${rel}: ${selector}`);
      }
      for (const [, prop, value] of body.matchAll(
        /(scrollbar-width|scrollbar-color)\s*:\s*([^;]+)/g,
      )) {
        if (!(prop === "scrollbar-width" && value.trim() === "none")) {
          offenders.push(`${rel}: ${selector} { ${prop}: ${value} }`);
        }
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("悬浮滚动条在 @layer scrollbars 下使用 thin 与主题色，不自绘 ::-webkit-scrollbar", () => {
  const css = readFileSync(CUSTOM, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const layer = /@layer scrollbars\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
  const [rule] = rules(layer);
  assert.deepEqual(rule?.selector.split(/\s*,\s*/), [
    ':root[data-scrollbars="overlay"]',
    ':root[data-scrollbars="overlay"] *',
  ]);
  assert.match(rule?.body ?? "", /scrollbar-width:\s*thin/);
  assert.match(rule?.body ?? "", /scrollbar-color:\s*var\(--docs-scrollbar-thumb\)\s+transparent/);
  for (const { selector } of rules(css)) {
    if (selector.includes("::-webkit-scrollbar")) {
      assert.ok(
        selector.split(/\s*,\s*/).every((part) => part.includes('[data-scrollbars="classic"]')),
        `::-webkit-scrollbar must be scoped to classic: ${selector}`,
      );
    }
  }
});

test("常驻滚动条在 custom.css 中不写标准属性（仅保留 Firefox @supports 兜底）", () => {
  const css = readFileSync(CUSTOM, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const outside = css.replace(/@layer scrollbars\s*\{[\s\S]*?\n\}/, "");
  const standard = /@supports not selector\(::-webkit-scrollbar\)\s*\{[\s\S]*?\n\}/;
  assert.doesNotMatch(outside.replace(standard, ""), /scrollbar-(width|color)\s*:/);
  assert.match(outside, standard);
});

test("Hero 演示区房间列表限制横向溢出并预留引导光环内边距", () => {
  const css = readFileSync(HERO_DEMO, "utf8");
  const rule = rules(css).find((entry) => entry.selector === ".hd-room-scroll");
  assert.ok(rule, ".hd-room-scroll rule should exist");
  assert.match(rule.body, /overflow-x:\s*hidden/);
  assert.match(rule.body, /overflow-y:\s*auto/);
  assert.doesNotMatch(rule.body, /scrollbar-width\s*:/);
});

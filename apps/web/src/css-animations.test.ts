import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const STYLES_DIR = path.join(import.meta.dirname, "styles");
const NON_COMPOSITED_PROPS = /\b(?:box-shadow|background-position(?:-[xy])?)\s*:/i;

function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractKeyframes(css: string): Map<string, string> {
  const result = new Map<string, string>();
  const re = /@keyframes\s+([a-zA-Z0-9_-]+)\s*\{/g;
  for (let match = re.exec(css); match; match = re.exec(css)) {
    const name = match[1]!;
    let depth = 1;
    let index = match.index + match[0].length;
    const start = index;
    while (index < css.length && depth > 0) {
      if (css[index] === "{") depth += 1;
      else if (css[index] === "}") depth -= 1;
      index += 1;
    }
    result.set(name, css.slice(start, index - 1));
  }
  return result;
}

describe("CSS infinite animation guard", () => {
  it("never animates box-shadow or background-position in infinite keyframes", () => {
    const files = readdirSync(STYLES_DIR).filter((file) => file.endsWith(".css"));
    const keyframes = new Map<string, { file: string; body: string }>();
    const infiniteNames = new Set<string>();

    for (const file of files) {
      const css = stripComments(readFileSync(path.join(STYLES_DIR, file), "utf8"));
      for (const [name, body] of extractKeyframes(css)) {
        keyframes.set(name, { file, body });
      }
      for (const match of css.matchAll(/animation(?:-name)?\s*:([^;]+);/g)) {
        const value = match[1]!;
        if (!/\binfinite\b/.test(value)) continue;
        for (const segment of value.split(",")) {
          for (const token of segment.trim().split(/\s+/)) {
            if (keyframes.has(token) || /^[a-z][a-z0-9-]+$/i.test(token)) {
              infiniteNames.add(token);
            }
          }
        }
      }
    }

    const offenders: string[] = [];
    for (const name of infiniteNames) {
      const def = keyframes.get(name);
      if (def && NON_COMPOSITED_PROPS.test(def.body)) {
        offenders.push(`${def.file}:@keyframes ${name}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("suppresses @ai-ins/vite permanent idle dock animations in dev-ai-ins.css", () => {
    const css = readFileSync(path.join(STYLES_DIR, "dev-ai-ins.css"), "utf8");
    expect(css).toContain(".ai-ins-dock-tucked::before");
    expect(css).toContain(".ai-ins-brand-diamond");
    expect(css).toContain(".ai-ins-brand-spark");
    expect(css).toContain("animation: none !important");
  });
});

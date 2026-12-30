import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const styles = new URL("./styles/", import.meta.url);
const read = (name: string) =>
  readFileSync(new URL(name, styles), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

describe("列表和卡片高亮", () => {
  it("保留分栏、表格的细线，不用单边色条或偏移内阴影标状态", () => {
    const bars: string[] = [];
    const sheets = readdirSync(styles).filter((file) => file.endsWith(".css"));
    // HTML 邮件的引用样式在独立文档里，没用到主页面的样式表。
    for (const name of [...sheets, "../mail-html.ts"]) {
      const css = read(name);
      for (const pattern of [
        /border-(?:left|inline-start)(?:-width)?:\s*(?:[2-9]|\d{2,})px/g,
        /border-(?:left|inline-start)(?:-color)?:[^;{}]*var\(--(?:accent|warning|success|danger|chat-marker)\)/g,
        /inset\s+[1-9]\d*px\s+0(?:px)?\b/g,
      ]) {
        for (const match of css.matchAll(pattern)) bars.push(name + " " + match[0]);
      }
    }
    expect(bars).toEqual([]);
  });

  it("阻塞状态通过摘要体现，不在卡片左边绘制色条", () => {
    for (const name of ["progress-overview.css", "whiteboard.css"]) {
      expect(read(name)).not.toMatch(
        /\.blocked\s+\.(?:overview-card|whiteboard-entry)::(?:before|after)\s*\{[^}]*\bwidth:\s*\d+px/,
      );
    }
  });
});

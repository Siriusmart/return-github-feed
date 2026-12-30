import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";

const ROOT = path.resolve(import.meta.dirname, "../../..");

const PREVIEWS = [
  "docs/assets/readme-preview.light.webp",
  "docs/assets/readme-preview.dark.webp",
  "docs/assets/readme-preview.en.light.webp",
  "docs/assets/readme-preview.en.dark.webp",
];

test("README desktop preview WebP assets exist with consistent 2000px transparent macOS framing", async () => {
  const sizes = new Set();
  for (const rel of PREVIEWS) {
    const file = path.join(ROOT, rel);
    assert.ok(existsSync(file), `missing preview asset: ${rel}`);
    const meta = await sharp(file).metadata();
    assert.equal(meta.format, "webp", `${rel} must be WebP`);
    assert.equal(meta.width, 2000, `${rel} should be 2000px wide`);
    assert.equal(
      meta.hasAlpha,
      true,
      `${rel} should have transparent alpha canvas for dark/light README`,
    );
    sizes.add(`${meta.width}x${meta.height}`);
  }
  assert.equal(
    sizes.size,
    1,
    `all 4 README preview variants should share identical dimensions: ${[...sizes].join(", ")}`,
  );
});

test("trilingual root READMEs and npm package README reference existing readme-preview light/dark assets", () => {
  const expected = [
    [
      "README.md",
      "docs/assets/readme-preview.en.dark.webp",
      "docs/assets/readme-preview.en.light.webp",
    ],
    [
      "README.zh-CN.md",
      "docs/assets/readme-preview.dark.webp",
      "docs/assets/readme-preview.light.webp",
    ],
    [
      "README.ja.md",
      "docs/assets/readme-preview.en.dark.webp",
      "docs/assets/readme-preview.en.light.webp",
    ],
    [
      "packages/superhive/README.md",
      "https://raw.githubusercontent.com/wangrongding/SuperHive/main/docs/assets/readme-preview.en.dark.webp",
      "https://raw.githubusercontent.com/wangrongding/SuperHive/main/docs/assets/readme-preview.en.light.webp",
    ],
  ];
  for (const [readme, darkSrc, lightSrc] of expected) {
    const content = readFileSync(path.join(ROOT, readme), "utf8");
    assert.ok(content.includes(`srcset="${darkSrc}"`), `${readme} missing dark preview ${darkSrc}`);
    assert.ok(content.includes(`src="${lightSrc}"`), `${readme} missing light preview ${lightSrc}`);
  }
});

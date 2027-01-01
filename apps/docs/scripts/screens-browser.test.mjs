import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "node:util";
import { resolveBrowser } from "./screens/firefox-driver.mjs";

test("macOS defaults strictly to Playwright Firefox and never falls back to Chrome", () => {
  assert.equal(resolveBrowser({ platform: "darwin", hasFirefox: true }), "firefox");
  assert.throws(
    () => resolveBrowser({ platform: "darwin", hasFirefox: false }),
    /未找到 Playwright Firefox/,
  );
  assert.equal(
    resolveBrowser({ browserArg: "chrome", platform: "darwin", hasFirefox: false }),
    "chrome",
  );
});

test("empty or whitespace --browser value is rejected instead of falling through to Chrome", () => {
  for (const invalid of ["", " ", "safari"]) {
    assert.throws(
      () => resolveBrowser({ browserArg: invalid, platform: "darwin", hasFirefox: true }),
      /--browser 只能是/,
    );
    assert.throws(
      () => resolveBrowser({ browserArg: invalid, platform: "linux", hasFirefox: false }),
      /--browser 只能是/,
    );
  }
  const { values } = parseArgs({
    args: ["--browser="],
    options: { browser: { type: "string" } },
  });
  assert.equal(values.browser, "");
  assert.throws(
    () => resolveBrowser({ browserArg: values.browser, platform: "darwin", hasFirefox: true }),
    /--browser 只能是/,
  );
});

test("non-macOS platforms default to Chrome and validate explicit --browser firefox", () => {
  assert.equal(resolveBrowser({ platform: "linux", hasFirefox: false }), "chrome");
  assert.equal(
    resolveBrowser({ browserArg: "firefox", platform: "linux", hasFirefox: true }),
    "firefox",
  );
  assert.throws(
    () => resolveBrowser({ browserArg: "firefox", platform: "linux", hasFirefox: false }),
    /未找到 Playwright Firefox/,
  );
});

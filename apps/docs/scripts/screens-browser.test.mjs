import assert from "node:assert/strict";
import test from "node:test";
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
  assert.throws(() => resolveBrowser({ browserArg: "safari" }), /--browser 只能是/);
});

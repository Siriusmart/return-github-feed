import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInContext } from "node:vm";
import { JSDOM } from "jsdom";
import { expect, it, vi } from "vitest";
import { checkPlugin, createPlugin } from "../plugin-tools.mjs";

it("scaffolds a standalone v2 plugin without overwriting existing work", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "hive-plugin-sdk-"));
  try {
    const dir = path.join(root, "my-notes");
    expect(await createPlugin(dir)).toMatchObject({ id: "my-notes", apiVersion: 2 });
    expect(await readFile(path.join(dir, "sdk.js"), "utf8")).toContain("createPluginClient");
    const script = path.join(dir, "panel.js");
    const custom = "throw Error('the checker must not run plugin scripts')";
    await writeFile(script, custom);
    await expect(createPlugin(dir)).rejects.toMatchObject({ code: "EEXIST" });
    expect(await readFile(script, "utf8")).toEqual(custom);
    expect((await checkPlugin(dir)).id).toBe("my-notes");
    const manifest = path.join(dir, "superhive-plugin.json");
    const json = JSON.parse(await readFile(manifest, "utf8"));
    await writeFile(manifest, JSON.stringify({ ...json, id: "different" }));
    await expect(checkPlugin(dir)).rejects.toThrow("Folder name");
    const { version: currentVersion } = JSON.parse(
      await readFile(
        path.resolve(import.meta.dirname, "../../../packages/superhive/package.json"),
        "utf8",
      ),
    );
    const nextMajor = Number(currentVersion.split(".")[0]) + 1;
    await writeFile(
      manifest,
      JSON.stringify({ ...json, engines: { superhive: `>=${nextMajor}.0.0` } }),
    );
    await expect(checkPlugin(dir)).rejects.toThrow("Incompatible");
    await writeFile(manifest, JSON.stringify(json));
    await rm(path.join(dir, "panel.html"));
    await expect(checkPlugin(dir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
it("validates the original example as v1", async () => {
  expect(
    await checkPlugin(path.resolve(import.meta.dirname, "../../../examples/plugins/dice")),
  ).toMatchObject({ apiVersion: 1, id: "dice" });
});

async function renderTestingPanel(dir) {
  const html = await readFile(path.join(dir, "panel.html"), "utf8");
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  const { window } = dom;
  const results = {
    "context.get": { locale: "zh-CN", theme: "light", operations: ["read", "create"] },
    "room.members": [],
    "events.subscribe": { ok: true },
    "records.list": { records: [], nextCursor: null },
  };
  const parent = {
    postMessage({ id, method }) {
      window.dispatchEvent(
        new window.MessageEvent("message", {
          source: parent,
          data: { superhive: 1, kind: "result", id, result: results[method] },
        }),
      );
    },
  };
  Object.defineProperty(window, "parent", { value: parent });
  try {
    const script = await readFile(path.join(dir, "panel.js"), "utf8");
    runInContext(script, dom.getInternalVMContext());
    await vi.waitFor(() => {
      expect(window.document.querySelector("#issues header button")?.textContent).toBe("登记问题");
      expect(window.document.querySelector(".issue-empty")?.textContent).toContain("还没有问题");
    });
  } finally {
    window.close();
  }
}

it("renders the sandbox panel on development server startup and hot rebuild", async () => {
  const { createServer } = await import("vite");
  const { bundledTestingPlugin } = await import("../testing-plugin-build");
  const root = await mkdtemp(path.join(tmpdir(), "hive-panel-build-"));
  const plugin = bundledTestingPlugin();
  vi.stubEnv("NODE_ENV", "development");
  try {
    const server = await createServer({
      configFile: false,
      mode: "development",
      root,
      publicDir: false,
      server: { middlewareMode: true, hmr: false, watch: null },
      optimizeDeps: { noDiscovery: true },
      plugins: [
        {
          name: "observe-panel-inputs",
          configureServer({ watcher }) {
            vi.spyOn(watcher, "add");
          },
        },
        plugin,
      ],
    });
    try {
      const dir = path.join(root, "dist/bundled-plugins/testing");
      expect(await checkPlugin(dir)).toMatchObject({ id: "testing", apiVersion: 2 });
      for (const filename of ["panel.html", "panel.css", "panel.js"])
        expect((await readFile(path.join(dir, filename))).length).toBeGreaterThan(100);
      await renderTestingPanel(dir);
      const watched = server.watcher.add.mock.calls.flatMap(([files]) => files);
      for (const source of [
        "select.tsx",
        "i18n/en.json",
        "styles/tokens.css",
        "../../../packages/protocol/src/plugin-sdk.ts",
        "../../../examples/plugins/testing/panel.html",
        "../../../examples/plugins/testing/superhive-plugin.json",
      ]) {
        expect(watched).toContain(path.resolve(import.meta.dirname, source));
      }
      const script = path.join(dir, "panel.js");
      const original = await readFile(script, "utf8");
      for (const source of ["testing-plugin.tsx", "select.tsx"]) {
        await rm(script);
        await plugin.handleHotUpdate({ file: path.resolve(import.meta.dirname, source) });
        expect(await readFile(script, "utf8"), source).toBe(original);
      }
      await renderTestingPanel(dir);
      await writeFile(script, "untouched");
      await plugin.handleHotUpdate({ file: path.join(import.meta.dirname, "App.tsx") });
      expect(await readFile(script, "utf8")).toBe("untouched");
    } finally {
      await server.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { force: true, recursive: true });
  }
});

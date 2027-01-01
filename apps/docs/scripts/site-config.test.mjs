import assert from "node:assert/strict";
import test from "node:test";
import {
  analyticsFor,
  docsAnalytics,
  getSiteConfig,
  prefixContentUrls,
  withBase,
} from "./site-config.mjs";
import { expectedRoutes } from "./navigation.mjs";

test("unconfigured previews cannot be indexed", () => {
  assert.equal(getSiteConfig({}).indexable, false);
  assert.equal(getSiteConfig({}).base, "/");
});

test("HTTPS production origin enables indexing, explicit noindex disables it", () => {
  assert.equal(getSiteConfig({ DOCS_SITE_URL: "https://docs.superhive.org" }).indexable, true);
  assert.equal(
    getSiteConfig({ DOCS_SITE_URL: "https://docs.superhive.org", DOCS_NOINDEX: "true" }).indexable,
    false,
  );
  assert.equal(getSiteConfig({ DOCS_SITE_URL: "http://localhost:4321" }).indexable, false);
  assert.equal(getSiteConfig({ DOCS_SITE_URL: "https://127.0.0.1" }).indexable, false);
});

test("canonical origin rejects credentials, paths, query strings and non-web protocols", () => {
  for (const site of [
    "https://user:secret@host.com",
    "https://host.com/docs/",
    "https://host.com/?query=1",
    "https://host.com/#hash",
    "file:///",
  ]) {
    assert.throws(() => getSiteConfig({ DOCS_SITE_URL: site }));
  }
});

test("subpath is normalized once and unsafe paths are rejected", () => {
  assert.equal(getSiteConfig({ DOCS_BASE_PATH: "/handbook/" }).base, "/handbook/");
  assert.equal(withBase("/guides/agents/", "/handbook/"), "/handbook/guides/agents/");
  for (const base of ["docs", "/docs", "//", "/../", "/a?b/"]) {
    assert.throws(() => getSiteConfig({ DOCS_BASE_PATH: base }));
  }
});

test("Markdown links and images respect base, anchors and external URLs stay untouched", () => {
  const nodes = [
    { type: "element", properties: { href: "/guides/agents/" } },
    { type: "element", properties: { src: "/media/diagram.svg" } },
    { type: "element", properties: { href: "#section" } },
    { type: "element", properties: { href: "https://other.com/" } },
    { type: "element", properties: { href: "//other.com/" } },
  ];
  prefixContentUrls("/handbook/")()({ children: nodes });
  assert.equal(nodes[0].properties.href, "/handbook/guides/agents/");
  assert.equal(nodes[1].properties.src, "/handbook/media/diagram.svg");
  assert.equal(nodes[2].properties.href, "#section");
  assert.equal(nodes[3].properties.href, "https://other.com/");
  assert.equal(nodes[4].properties.href, "//other.com/");
});

test("local illustrations receive dimensions and lazy loading", () => {
  const image = { type: "element", tagName: "img", properties: { src: "/media/workroom.svg" } };
  prefixContentUrls("/handbook/")()({ children: [image] });
  assert.equal(image.properties.width, 680);
  assert.equal(image.properties.height, 460);
  assert.equal(image.properties.loading, "lazy");
  assert.equal(image.properties.src, "/handbook/media/workroom.svg");
});

test("navigation requires twenty-seven unique documentation routes in each language", () => {
  assert.equal(expectedRoutes.length, 54);
  assert.equal(new Set(expectedRoutes).size, 54);
  assert.ok(expectedRoutes.includes("guides/studio-3d/"));
  assert.ok(expectedRoutes.includes("en/guides/studio-3d/"));
  assert.ok(expectedRoutes.includes("guides/remote-access/"));
  assert.ok(expectedRoutes.includes("en/guides/remote-access/"));
  assert.ok(expectedRoutes.includes("guides/mail/"));
  assert.ok(expectedRoutes.includes("en/guides/mail/"));
  assert.ok(expectedRoutes.includes("reference/telemetry/"));
  assert.ok(expectedRoutes.includes("en/reference/telemetry/"));
  assert.ok(expectedRoutes.includes("reference/documentation/"));
  assert.ok(expectedRoutes.includes("en/reference/documentation/"));
  assert.ok(expectedRoutes.includes("en/"));
  assert.ok(expectedRoutes.includes("guides/contributing/"));
  assert.ok(expectedRoutes.includes("en/guides/contributing/"));
  assert.ok(expectedRoutes.includes("guides/cloud-deployment/"));
  assert.ok(expectedRoutes.includes("en/guides/cloud-deployment/"));
  assert.ok(expectedRoutes.includes("guides/plugins/"));
  assert.ok(expectedRoutes.includes("en/guides/plugins/"));
  assert.ok(expectedRoutes.includes("guides/updating/"));
  assert.ok(expectedRoutes.includes("en/guides/updating/"));
});

test("interface screenshots expand into themed 2x image pairs", () => {
  const tree = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "p",
        properties: {},
        children: [
          {
            type: "element",
            tagName: "img",
            properties: { src: "/media/screens/ask.png", alt: "提问卡片" },
          },
        ],
      },
    ],
  };
  prefixContentUrls("/handbook/")()(tree);
  const images = tree.children[0].children;
  assert.deepEqual(
    images.map((image) => [image.properties.src, image.properties.className.join(" ")]),
    [
      ["/handbook/media/screens/ask.light.png", "docs-shot dark:sl-hidden"],
      ["/handbook/media/screens/ask.dark.png", "docs-shot light:sl-hidden"],
    ],
  );
  assert.ok(images.every((image) => image.properties.alt === "提问卡片"));
  assert.ok(
    images.every(
      (image) => Number.isInteger(image.properties.width) && image.properties.width < 900,
    ),
  );
});

test("promo images expand into themed 2x pairs too, English pages take the English set", () => {
  const image = () => ({
    type: "root",
    children: [
      {
        type: "element",
        tagName: "img",
        properties: { src: "/media/promo/feishu-group.png", alt: "飞书群" },
      },
    ],
  });
  const zh = image();
  prefixContentUrls("/")()(zh, { path: "/x/src/content/docs/guides/im.md" });
  assert.deepEqual(
    zh.children.map((node) => node.properties.src),
    ["/media/promo/feishu-group.light.png", "/media/promo/feishu-group.dark.png"],
  );
  const en = image();
  prefixContentUrls("/")()(en, { path: "/x/src/content/docs/en/guides/im.md" });
  assert.deepEqual(
    en.children.map((node) => node.properties.src),
    ["/media/promo/feishu-group.en.light.png", "/media/promo/feishu-group.en.dark.png"],
  );
  // 2400×1350 的图按 1200×675 显示
  assert.ok(en.children.every((node) => node.properties.width === 1200));
});

test("only the official site carries the visit statistics script", () => {
  assert.equal(
    analyticsFor(getSiteConfig({ DOCS_SITE_URL: "https://superhive.dev" }).site),
    docsAnalytics,
  );
  for (const site of [
    "https://docs.example.invalid",
    "http://localhost:4321",
    "http://superhive.dev",
    "https://docs.superhive.org",
    "https://superhive-docs.pages.dev",
    "https://preview.superhive.dev",
  ]) {
    assert.equal(analyticsFor(site), undefined, site);
  }
  // 统计按 data-domains 再核对一遍当前域名，必须和正式站一致
  assert.equal(docsAnalytics.domain, "superhive.dev");
  assert.match(docsAnalytics.src, /^https:\/\//);
  assert.match(docsAnalytics.websiteId, /^[0-9a-f-]{36}$/);
});

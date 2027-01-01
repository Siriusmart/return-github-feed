import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "cheerio";
import sharp from "sharp";
import { analyticsFor, getSiteConfig, withBase } from "./site-config.mjs";
import { expectedRoutes } from "./navigation.mjs";
import { repoUrl } from "./project-links.mjs";

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(appRoot, "dist");
const { site, base, indexable } = getSiteConfig();
const analytics = analyticsFor(site);
const errors = [];
const documents = new Map();

function walk(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const filepath = join(directory, entry.name);
    return entry.isDirectory() ? walk(filepath) : [filepath];
  });
}

function check(condition, message) {
  if (!condition) errors.push(message);
}

for (const filepath of walk(output).filter((file) => file.endsWith(".html"))) {
  const html = readFileSync(filepath, "utf8");
  check(
    !/data-ai-ins-source|ai-ins\/client|\/__ai-ins-agent|\/__ai-ins-config/.test(html),
    `${relative(output, filepath)}: AI Ins development tooling leaked into production HTML`,
  );
  const relativePath = relative(output, filepath).replaceAll("\\", "/");
  const route = relativePath === "index.html" ? "" : relativePath.replace(/index\.html$/, "");
  documents.set(new URL(withBase(route, base), site).href, {
    filepath,
    dom: load(html),
  });
}

const titles = new Set();
const descriptions = new Set();
const pagesByLang = { "zh-CN": 0, en: 0 };
const homes = { "zh-CN": new URL(base, site).href, en: new URL(withBase("en/", base), site).href };
const cards = { "zh-CN": "social-card.png", en: "social-card.en.png" };
// 英文页允许出现的中文：语言切换里的「简体中文」（带 lang="zh-CN"），以及照抄的 CLI 输出
const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/;
const englishAllowlist = ["Web UI："];
let pages = 0;
let images = 0;
let links = 0;

const counterpart = (url) => {
  const path = url.slice(homes["zh-CN"].length);
  return path.startsWith("en/") ? homes["zh-CN"] + path.slice(3) : `${homes.en}${path}`;
};

for (const [url, { filepath, dom }] of documents) {
  const is404 = /(?:^|\/)404(?:\.html|\/index\.html)$/.test(relative(output, filepath));
  const label = relative(output, filepath);
  const lang = url.startsWith(homes.en) ? "en" : "zh-CN";
  check(dom("html").attr("lang") === lang, `${label}: html lang should be ${lang}`);
  if (lang === "en") {
    const page = dom.root().clone();
    page.find("script, style, [lang='zh-CN']").remove();
    const leftovers = [
      page.text(),
      ...page
        .find("[alt], [title], [aria-label], meta[content]")
        .toArray()
        .flatMap((element) =>
          ["alt", "title", "aria-label", "content"].map((name) => element.attribs[name] ?? ""),
        ),
    ]
      .map((text) => englishAllowlist.reduce((rest, allowed) => rest.replaceAll(allowed, ""), text))
      .flatMap((text) => text.match(new RegExp(`.{0,12}${CJK.source}+.{0,12}`, "g")) ?? []);
    check(
      !leftovers.length,
      `${label}: Chinese text left on English page: ${leftovers.slice(0, 3).join(" | ")}`,
    );
  }
  // 访问统计：正式站每页（含 404）一个统计脚本，指向文档站点；别的构建一个都不带
  const trackers = dom("script[data-website-id]");
  check(
    analytics
      ? trackers.length === 1 &&
          trackers.attr("src") === analytics.src &&
          trackers.attr("data-website-id") === analytics.websiteId &&
          trackers.attr("data-domains") === analytics.domain &&
          trackers.attr("data-do-not-track") === "true"
      : trackers.length === 0,
    `${label}: ${analytics ? "missing or wrong visit statistics script" : "visit statistics script outside the official site"}`,
  );
  check(dom("h1").length === 1, `${label}: requires exactly one H1`);
  const robots = dom('meta[name="robots"]').attr("content") || "";
  check(robots.includes("noindex") === (!indexable || is404), `${label}: wrong indexing policy`);
  const imageUrl = new URL(withBase(cards[lang], base), site).href;
  const imageAlt = dom('meta[property="og:image:alt"]').attr("content")?.trim();
  check(
    imageAlt?.includes("SuperHive") && CJK.test(imageAlt) === (lang === "zh-CN"),
    `${label}: missing or untranslated sharing image alt`,
  );
  for (const [name, expected] of [
    ["og:image", imageUrl],
    ["og:image:width", "1200"],
    ["og:image:height", "630"],
    ["og:image:alt", imageAlt],
    ["twitter:card", "summary_large_image"],
    ["twitter:image", imageUrl],
    ["twitter:image:alt", imageAlt],
  ]) {
    const meta = dom(`meta[${name.startsWith("og:") ? "property" : "name"}="${name}"]`);
    check(
      meta.length === 1 && meta.attr("content") === expected,
      `${label}: expected one ${name} with content "${expected}"`,
    );
  }
  if (is404) {
    check(robots.includes("noindex"), "404 must not be indexed");
    check(dom("[data-pagefind-ignore]").length > 0, "404 must be excluded from static search");
    continue;
  }
  pages += 1;
  pagesByLang[lang] += 1;
  const title = dom("title").text();
  const description = dom('meta[name="description"]').attr("content") || "";
  check(title.length > 5 && !titles.has(title), `${label}: missing or duplicated title`);
  check(
    description.length >= 20 && !descriptions.has(description),
    `${label}: missing or duplicated description`,
  );
  const [minLength, maxLength] = lang === "en" ? [80, 170] : [50, 120];
  check(
    description.length >= minLength && description.length <= maxLength,
    `${label}: description should be ${minLength}–${maxLength} characters, received ${description.length}`,
  );
  // 每页都标明另一种语言的对应页，x-default 指向中文
  const alternates = Object.fromEntries(
    dom('link[rel="alternate"][hreflang]')
      .toArray()
      .map((element) => [element.attribs.hreflang, element.attribs.href]),
  );
  const zhUrl = lang === "zh-CN" ? url : counterpart(url);
  const enUrl = lang === "en" ? url : counterpart(url);
  check(
    alternates["zh-CN"] === zhUrl && alternates.en === enUrl && alternates["x-default"] === zhUrl,
    `${label}: hreflang must link zh-CN, en and x-default (zh-CN) versions`,
  );
  check(
    documents.has(counterpart(url)),
    `${label}: missing ${lang === "en" ? "Chinese" : "English"} version`,
  );
  titles.add(title);
  descriptions.add(description);
  check(dom('link[rel="canonical"]').length === 1, `${label}: requires one canonical`);
  check(dom('link[rel="canonical"]').attr("href") === url, `${label}: incorrect canonical`);
  check(dom('meta[property="og:url"]').attr("content") === url, `${label}: incorrect OG URL`);
  check(
    dom('meta[property="og:description"]').attr("content") === description,
    `${label}: OG description differs`,
  );
  check(dom("main").text().trim().length > 100, `${label}: body must be available in static HTML`);
  const schemas = dom('script[type="application/ld+json"]');
  check(schemas.length > 0, `${label}: missing structured data`);
  const isHome = url === homes[lang];
  const headerTitle = isHome ? "SuperHive" : lang === "en" ? "SuperHive Docs" : "SuperHive 文档";
  check(
    dom("header .site-title").text().trim() === headerTitle,
    `${label}: expected header brand "${headerTitle}"`,
  );
  if (isHome) {
    // 产品预览紧跟标题和下载入口，关掉 JS 或开启省流量模式也有对应主题的静态界面。
    const hero = dom(".hl-hero");
    const copy = hero.children(".hl-hero-copy");
    const preview = copy.next(".hl-window-wrap").find("[data-hl-demo]");
    check(
      hero.children().length === 2 &&
        copy.find("h1").length === 1 &&
        copy.find(".hl-actions .hl-btn-primary").attr("href") === `${repoUrl}/releases/latest` &&
        copy.find(".hl-actions .hl-btn-ghost").attr("href") ===
          new URL("start/quickstart/", url).pathname &&
        preview.attr("data-hl-demo") === lang,
      `${label}: expected hero copy and download links immediately above the product demo`,
    );
    for (const theme of ["dark", "light"]) {
      const shot = preview.find(`img.hl-shot-${theme}`);
      check(
        shot.length === 1 &&
          !!shot.attr("alt") &&
          shot.attr("src")?.endsWith(`/studio.${lang === "en" ? "en." : ""}${theme}.1600.webp`) &&
          shot.attr("width") === "2880" &&
          shot.attr("height") === "1800",
        `${label}: missing ${theme} product preview or dimensions`,
      );
    }

    // 3D 房间展示区：昼夜切换按钮、双主题 16:9 WebP 大图与 4 个亮点卡片
    const studio3d = dom("#studio-3d");
    check(
      studio3d.find("[data-hl-scene='light']").length === 1 &&
        studio3d.find("[data-hl-scene='dark']").length === 1 &&
        studio3d.find(".hl-studio3d-grid .hl-tile").length === 4,
      `${label}: expected #studio-3d day/night switcher and 4 highlights`,
    );
    for (const theme of ["dark", "light"]) {
      const shot = studio3d.find(`img.hl-studio3d-shot.is-${theme}`);
      check(
        shot.length === 1 &&
          !!shot.attr("alt") &&
          shot
            .attr("src")
            ?.endsWith(`/studio-3d.${lang === "en" ? "en." : ""}${theme}.1600.webp`) &&
          shot.attr("width") === "3840" &&
          shot.attr("height") === "2160",
        `${label}: missing ${theme} 3D room showcase image or dimensions`,
      );
    }
    check(
      dom("#tools .hl-tool-card").length === 4,
      `${label}: expected 4 capability cards in #tools`,
    );

    // 蜂巢的两圈固定为 6 + 12 格，增减运行时时也要重新检查两种语言的排布。
    const cells = dom("#agents .hl-cell");
    const order = cells.toArray().map((cell) =>
      Number(
        dom(cell)
          .attr("style")
          ?.match(/--order:\s*(\d+)/)?.[1],
      ),
    );
    check(
      order[9] === 0 &&
        [4, 5, 8, 10, 13, 14].every((i) => order[i] >= 1 && order[i] <= 6) &&
        order.toSorted((a, b) => a - b).every((value, index) => value === index),
      `${label}: expected hero hive assembly from center to inner and outer rings`,
    );
    const names = cells.not(".hl-core").find(".hl-name").clone();
    names.find(".hl-short").remove();
    const distinct = new Set(names.toArray().map((element) => dom(element).text().trim()));
    check(
      cells.length === 19 &&
        cells.eq(9).is(".hl-core[aria-hidden=true]") &&
        distinct.size === 18 &&
        !distinct.has("") &&
        dom("#agents .hl-kicker").text().trim().startsWith(String(distinct.size)),
      `${label}: expected SuperHive surrounded by 18 distinct named runtimes`,
    );
  }
  schemas.toArray().forEach((schema) => {
    try {
      const data = JSON.parse(dom(schema).text());
      check(data["@context"] === "https://schema.org", `${label}: invalid schema context`);
      check(Array.isArray(data["@graph"]), `${label}: missing schema graph`);
      const graph = data["@graph"] ?? [];
      check(
        graph.filter((item) => "inLanguage" in item).every((item) => item.inLanguage === lang),
        `${label}: JSON-LD inLanguage should be ${lang}`,
      );
      const breadcrumb = graph.find((item) => item["@type"] === "BreadcrumbList");
      check(
        breadcrumb?.itemListElement?.length === (isHome ? 1 : 2) &&
          breadcrumb.itemListElement.at(-1).item === url,
        `${label}: BreadcrumbList must end at this page`,
      );
      const software = graph.find((item) => item["@type"] === "SoftwareApplication");
      if (isHome) {
        check(
          software?.name === "SuperHive" &&
            software.applicationCategory === "DeveloperApplication" &&
            software.offers?.price === "0" &&
            software.sameAs?.some((link) => link.includes("npmjs.com")),
          `${label}: home needs a SoftwareApplication with GitHub and npm links`,
        );
      } else {
        check(!software, `${label}: SoftwareApplication belongs on the home page only`);
      }
    } catch {
      errors.push(`${label}: invalid JSON-LD`);
    }
  });
  dom("img")
    .toArray()
    .forEach((element) => {
      images += 1;
      const image = dom(element);
      check(Boolean(image.attr("alt")?.trim()), `${label}: image needs meaningful alt`);
      check(
        Boolean(image.attr("width") && image.attr("height")),
        `${label}: image dimensions missing`,
      );
      if (image.parents("main").length) {
        check(
          image.attr("loading") === "lazy" || image.attr("fetchpriority") === "high",
          `${label}: image load priority missing`,
        );
      }
      const source = image.attr("src");
      if (source) validateTarget(source, url, label, false);
    });
  dom("a[href], link[rel='stylesheet'], link[rel='icon'], link[rel='shortcut icon']")
    .toArray()
    .forEach((element) => {
      links += 1;
      validateTarget(dom(element).attr("href"), url, label, true);
    });
}

function validateTarget(href, current, label, validateHash) {
  if (!href || /^(mailto:|tel:|javascript:|data:)/.test(href)) return;
  const target = new URL(href, current);
  if (target.origin !== site) return;
  check(target.pathname.startsWith(base), `${label}: link escapes deployment base: ${href}`);
  const pathname = decodeURIComponent(target.pathname.slice(base.length));
  const local = join(output, pathname);
  const targetFile =
    existsSync(local) && statSync(local).isDirectory() ? join(local, "index.html") : local;
  check(existsSync(targetFile), `${label}: broken local target: ${href}`);
  if (target.hash && validateHash) {
    const key = new URL(target.pathname, site).href;
    const document = documents.get(key);
    if (document) {
      const anchor = decodeURIComponent(target.hash.slice(1));
      check(
        document
          .dom("[id]")
          .toArray()
          .some((element) => element.attribs.id === anchor),
        `${label}: missing anchor: ${href}`,
      );
    }
  }
}

check(pages >= 38, `Expected at least 38 documentation pages, received ${pages}`);
check(
  pagesByLang["zh-CN"] === pagesByLang.en,
  `Chinese and English page counts differ: ${pagesByLang["zh-CN"]} vs ${pagesByLang.en}`,
);
for (const route of expectedRoutes) {
  check(
    documents.has(new URL(withBase(route, base), site).href),
    `Required documentation route missing: ${route || "/"}`,
  );
}
check(images >= 6, `Expected at least 6 illustrations, received ${images}`);
check(existsSync(join(output, "pagefind/pagefind.js")), "Static Pagefind search bundle missing");
async function cardPixels(filename) {
  const image = sharp(join(output, filename));
  const { format, width, height } = await image.metadata();
  check(format === "png" && width === 1200 && height === 630, `${filename}: expected 1200×630 PNG`);
  return image.ensureAlpha().raw().toBuffer();
}
const zhCard = await cardPixels(cards["zh-CN"]);
const enCard = await cardPixels(cards.en);
check(!zhCard.equals(enCard), "English and Chinese sharing images must differ");
const robots = readFileSync(join(output, "robots.txt"), "utf8");
check(
  indexable ? robots.includes("Allow: /") : robots.includes("Disallow: /"),
  "robots.txt indexing policy differs",
);
check(
  robots.includes(`${site}${base}sitemap-index.xml`),
  "robots sitemap must respect origin and base",
);
const read = (file) =>
  existsSync(join(output, file)) ? readFileSync(join(output, file), "utf8") : "";
// 中文在根路径，英文在 en/ 下，各自只列本语言的页面
const llmsFiles = {
  "zh-CN": { dir: "", title: "SuperHive 文档", source: "来源：" },
  en: { dir: "en/", title: "SuperHive Docs", source: "Source: " },
};
for (const [lang, { dir, title, source }] of Object.entries(llmsFiles)) {
  const llms = read(`${dir}llms.txt`);
  const llmsFull = read(`${dir}llms-full.txt`);
  check(
    llms.startsWith(`# ${title}\n\n> `),
    `${dir}llms.txt needs a title and a summary blockquote`,
  );
  check(llmsFull.startsWith(`# ${title}`), `${dir}llms-full.txt missing`);
  for (const [url, { filepath }] of documents) {
    if (filepath.endsWith("404.html") || filepath.endsWith("404/index.html")) continue;
    const own = url.startsWith(homes.en) === (lang === "en");
    check(
      llms.includes(`](${url})`) === own,
      `${dir}llms.txt ${own ? "missing" : "should not list"} ${url}`,
    );
    check(
      llmsFull.includes(`${source}${url}\n`) === own,
      `${dir}llms-full.txt ${own ? "missing" : "should not include"} ${url}`,
    );
  }
  check(
    !/^(?:import |<[A-Z])/m.test(llmsFull),
    `${dir}llms-full.txt must not contain MDX imports or components`,
  );
  if (lang === "en") {
    const leftover = llmsFull
      .replaceAll("Web UI：", "")
      .match(new RegExp(`.{0,12}${CJK.source}+.{0,12}`));
    check(!leftover, `en/llms-full.txt contains Chinese text: ${leftover?.[0]}`);
  }
}

const sitemapFiles = walk(output).filter((file) => /sitemap.*\.xml$/.test(file));
const sitemapUrls = sitemapFiles.flatMap((file) =>
  [...readFileSync(file, "utf8").matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]),
);
for (const [url, { filepath }] of documents) {
  if (!/404(?:\.html|\/index\.html)$/.test(filepath))
    check(sitemapUrls.includes(url), `Sitemap missing ${url}`);
}
check(!sitemapUrls.some((url) => url.includes("404")), "404 must not appear in sitemap");

for (const filepath of walk(output).filter((file) => /\.(?:js|mjs|css)$/.test(file))) {
  check(
    !/data-ai-ins-source|ai-ins\/client|\/__ai-ins-agent|\/__ai-ins-config/.test(
      readFileSync(filepath, "utf8"),
    ),
    `${relative(output, filepath)}: AI Ins development tooling leaked into production assets`,
  );
}

if (errors.length) {
  console.error(errors.join("\n"));
  assert.fail(`${errors.length} static documentation checks failed`);
}
console.log(
  `Verified ${pages} static pages, ${images} images and ${links} links; metadata, JSON-LD, sitemap, robots, search and ${base} deployment paths passed.`,
);

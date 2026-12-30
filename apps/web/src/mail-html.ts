import DOMPurify from "dompurify";

/**
 * 阅读视图里的 HTML 邮件：外面的人写的 HTML，三道关才放出来。
 *
 * 1. 这里先洗：DOMPurify 去掉脚本、事件属性、表单、嵌入对象、<base>、<meta>；
 *    链接只留 http(s) / mailto / tel，一律新标签页打开（rel="noopener noreferrer"）；
 *    远程图片（<img>、background 属性）不显示时把地址拿掉（防追踪像素）：默认显示，房主在设置里关了
 *    「自动显示邮件里的图片」、或发件人可能是伪造的，就先拿掉，点提示条上的按钮才放回去（见 mail-reader.tsx）；
 *    cid 内嵌图片服务端已换成 data: 地址，照常显示。
 * 2. 放进 sandbox iframe：不给 allow-scripts、allow-forms、allow-top-navigation——信里的脚本不跑、
 *    表单交不了、跳不走这个页面。给的只有 allow-popups（链接能开新标签页）、allow-popups-to-escape-sandbox
 *    （新开的网页是正常网页，不带沙箱限制）和 allow-same-origin：同源只为让网页从外面量出正文多高、
 *    让纸面贴合内容；没有脚本权限，信里的内容用不上同源（脚本、事件属性第一道就洗掉了，漏了也跑不了）。
 * 3. iframe 里再加一条 CSP：默认什么都不许连；图片只许 data:，显示远程图片时才加上 https: / http:；
 *    样式只许内联。就算洗漏了什么，也执行不了、连不出去；CSS 里的 url() 远程图片同样被它挡住。
 *
 * 深色主题下也用白底：HTML 邮件的配色是发件人按白底设计的，反色会把 logo、按钮、表格底色弄乱，
 * 白色纸面在深色界面里一样看得清。
 */

const FORBID_TAGS = [
  "script",
  "iframe",
  "frame",
  "frameset",
  "object",
  "embed",
  "applet",
  "form",
  "input",
  "button",
  "textarea",
  "select",
  "option",
  "link",
  "meta",
  "base",
  "portal",
  "noscript",
  "template",
  "video",
  "audio",
  "source",
  "track",
];

const FORBID_ATTR = ["srcset", "action", "formaction", "ping", "download", "autofocus", "poster"];

const LINK = /^(?:https?:|mailto:|tel:)/i;
const REMOTE = /^(?:https?:)?\/\//i;
const INLINE_IMAGE =
  /^data:image\/(?:png|jpe?g|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon|svg\+xml)[;,]/i;
const CSS_REMOTE_URL = /url\(\s*(['"]?)\s*(?:https?:)?\/\//gi;

/** 只给邮件用的 DOMPurify 实例：文档预览那边在默认实例上装了钩子（去掉所有外链），不能互相影响 */
let purifier: ReturnType<typeof DOMPurify> | undefined;
/** 这一次清洗的设置和计数：钩子是装在实例上的，靠它把参数带进去（同步执行，不会串） */
let pass: { showImages: boolean; disableLinks: boolean; remote: number } | undefined;

function instance(): ReturnType<typeof DOMPurify> {
  if (purifier) return purifier;
  purifier = DOMPurify(window);
  purifier.addHook("afterSanitizeAttributes", (node) => {
    const current = pass;
    if (!current || !(node instanceof Element)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "a" || tag === "area") {
      const href = node.getAttribute("href")?.trim() ?? "";
      node.removeAttribute("target");
      if (href.startsWith("#")) return;
      if (!LINK.test(href) || current.disableLinks) {
        // 发件人可能是伪造的：链接点不了，鼠标移上去还能看到原来指向哪
        node.removeAttribute("href");
        if (href && LINK.test(href)) node.setAttribute("title", href);
        return;
      }
      node.setAttribute("target", "_blank");
      node.setAttribute("rel", "noopener noreferrer");
      return;
    }
    for (const attribute of ["src", "background"] as const) {
      const value = node.getAttribute(attribute)?.trim();
      if (!value) continue;
      if (INLINE_IMAGE.test(value)) continue;
      if (REMOTE.test(value)) {
        current.remote += 1;
        if (current.showImages) continue;
      }
      // 不显示的远程图片、别的地址（file:、残留的 cid: 之类）都拿掉
      node.removeAttribute(attribute);
    }
    const style = node.getAttribute("style");
    if (style && CSS_REMOTE_URL.test(style)) current.remote += 1;
    CSS_REMOTE_URL.lastIndex = 0;
  });
  return purifier;
}

const BASE_CSS = [
  "html{color-scheme:light;background:#fff}",
  "body{margin:0;padding:16px 20px 24px;background:#fff;color:#1f2328;",
  "font:14px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Hiragino Sans GB','Microsoft YaHei',sans-serif;",
  "overflow-wrap:anywhere}",
  "img{max-width:100%;height:auto}",
  "a{color:#0969da}",
  "a:not([href]){color:inherit;text-decoration:none;cursor:default}",
  "pre{white-space:pre-wrap}",
  "blockquote{margin:.4em 0;padding:.5em .8em;border-radius:8px;background:#0000000d;color:#57606a}",
].join("");

export type PreparedMailHtml = {
  /** 放进 <iframe srcdoc> 的整页 */
  srcdoc: string;
  /** 远程图片有几处（包括 CSS 里的 url()）：没显示又有，就在上面给「显示图片」 */
  remoteImages: number;
};

function cspOf(showImages: boolean): string {
  return [
    "default-src 'none'",
    `img-src data:${showImages ? " https: http:" : ""}`,
    "style-src 'unsafe-inline'",
    "font-src data:",
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

export function prepareMailHtml(
  html: string,
  options: { showImages: boolean; disableLinks?: boolean },
): PreparedMailHtml {
  const purify = instance();
  const current = {
    showImages: options.showImages,
    disableLinks: Boolean(options.disableLinks),
    remote: 0,
  };
  pass = current;
  let body: string;
  try {
    body = purify.sanitize(html, {
      // 整封信常写成 <html><head><style>…</style></head><body>…：FORCE_BODY 让开头的 <style> 留在正文里
      FORCE_BODY: true,
      FORBID_TAGS,
      FORBID_ATTR,
      ALLOW_DATA_ATTR: false,
    }) as unknown as string;
  } finally {
    // 清洗中途出错也不能让下一次沿用这次的设置
    pass = undefined;
  }
  const remote = current.remote;
  // <style> 里的 url(https://…) 也是远程图片：只计数，挡不挡由 CSP 管
  const styleRemote = [...body.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].reduce(
    (count, match) => count + (match[1]!.match(CSS_REMOTE_URL)?.length ?? 0),
    0,
  );
  const srcdoc = [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${cspOf(options.showImages)}">`,
    '<meta name="referrer" content="no-referrer">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<style>${BASE_CSS}</style>`,
    `</head><body>${body}</body></html>`,
  ].join("");
  return { srcdoc, remoteImages: remote + styleRemote };
}

/**
 * sandbox：不给脚本、表单、顶层跳转；链接开新标签页，开出去的网页不带沙箱。
 * allow-same-origin 只为从外面量正文高度（见文件开头）；千万别再加 allow-scripts——两个一起给，信里的脚本就能拆掉沙箱
 */
export const MAIL_FRAME_SANDBOX = "allow-same-origin allow-popups allow-popups-to-escape-sandbox";

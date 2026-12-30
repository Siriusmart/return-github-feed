// 导出桌面端已有的内置头像，来源及许可见 web/src/provider-logos.tsx。
// 静态打包供原生和 Web 共用，不接收服务器下发的 SVG，不在手机上加载 React DOM。
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { AGENT_AVATARS } from "@superhive/protocol";
import { ProviderLogo } from "../../web/src/provider-logos.tsx";

const desktop = createRequire(new URL("../../web/package.json", import.meta.url));
const { createElement } = desktop("react");
const { renderToStaticMarkup } = desktop("react-dom/server");

const logos = Object.fromEntries(
  AGENT_AVATARS.map((provider) => {
    const svg = renderToStaticMarkup(createElement(ProviderLogo, { provider }), {
      identifierPrefix: provider,
    });
    return [provider, svg.replace(/ (class|aria-hidden|focusable|data-logo)="[^"]*"/g, "")];
  }),
);
writeFileSync(
  new URL("../src/provider-logos.json", import.meta.url),
  JSON.stringify(logos, null, 2) + "\n",
);

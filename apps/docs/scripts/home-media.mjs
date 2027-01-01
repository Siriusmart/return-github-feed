// 首页用的大图：缩成 960、1600、2400 宽的 WebP，放到 public/media/home/。
// - studio：首屏实景窗口，来自 public/media/screens/ 的演示环境截图（重截 docs:screens 后跑一次）
// - studio-3d：「3D 房间」昼夜双景展示，来自 public/media/screens/ 的 3D 房间演示截图
// - feishu-group：「飞书 · 微信」那一节的飞书群宣传图，来自 public/media/promo/（重出 promo:feishu 后跑一次）
// 都是中英、明暗四份。
import { mkdirSync } from "node:fs";
import sharp from "sharp";

const sources = {
  studio: new URL("../public/media/screens/", import.meta.url),
  "studio-3d": new URL("../public/media/screens/", import.meta.url),
  "feishu-group": new URL("../public/media/promo/", import.meta.url),
};
const output = new URL("../public/media/home/", import.meta.url);
mkdirSync(output, { recursive: true });

for (const [name, dir] of Object.entries(sources)) {
  for (const lang of ["", "en."]) {
    for (const theme of ["dark", "light"]) {
      for (const width of [960, 1600, 2400]) {
        const source = new URL(`${name}.${lang}${theme}.png`, dir);
        const target = new URL(`${name}.${lang}${theme}.${width}.webp`, output);
        await sharp(source.pathname)
          .resize({ width })
          .webp({ quality: width > 1600 ? 72 : 78, effort: 6 })
          .toFile(target.pathname);
      }
    }
  }
}
console.log("home media written to public/media/home/");

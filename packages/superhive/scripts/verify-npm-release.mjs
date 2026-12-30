// 从公开注册表读取 latest，避免发布者的 npm 配置或本机缓存影响验证。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const [, , version, archive] = process.argv;
const integrity = "sha512-" + createHash("sha512").update(readFileSync(archive)).digest("base64");
const response = await fetch("https://registry.npmjs.org/superhive", {
  signal: AbortSignal.timeout(5000),
  cache: "no-store",
});
if (!response.ok) throw new Error(`npm registry HTTP ${response.status}`);
const metadata = await response.json();
const latest = metadata["dist-tags"]?.latest;
if (latest !== version) {
  console.info(`npm latest = ${latest}，等待 ${version}`);
  process.exitCode = 1;
} else if (metadata.versions?.[version]?.dist?.integrity !== integrity) {
  throw new Error(`npm ${version} 的完整性校验值与已测试的包不一致`);
} else {
  console.info(`npm latest = ${version}，SHA-512 与已测试的包一致`);
}

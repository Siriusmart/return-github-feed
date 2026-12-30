// 文档配图用的演示 Server：临时目录里造一个演示仓库和演示数据，起一个只监听 127.0.0.1 的 Hive Server，
// 再让几位「假成员」经真实协议上线、发消息、提问、上报执行过程，界面上看到的就是平时的样子。
//
// 由 screens.mjs 用 tsx 拉起（要直接导入 Server 源码），不单独运行。就绪后在标准输出打一行
// `DEMO_READY <json>`；收到 SIGTERM 后关掉 Server 并删除临时目录。
//
// 不碰真实数据：HOME、数据库、仓库都在临时目录里；飞书只用不联网的假驱动、不阻止睡眠、本机 Agent 只用假进程；
// Agent CLI 检测用临时 HOME 里的假命令，最新版本也是写死的演示数据，不联网。
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";

const ROOT = path.resolve(import.meta.dirname, "../../../..");
const SERVER = path.join(ROOT, "apps/server");
const HOME = process.env.HOME;
if (!HOME || !process.env.HIVE_DEMO_ROOT || path.resolve(HOME) !== process.env.HIVE_DEMO_ROOT)
  throw new Error("demo-server 要由 screens.mjs 拉起：HOME 必须是临时演示目录");

const { buildApp } = await import(path.join(SERVER, "src/app.ts"));
const { HiveDatabase } = await import(path.join(SERVER, "src/database.ts"));
const { AgentCliManager } = await import(path.join(SERVER, "src/agent-clis.ts"));
const { WorktreeManager } = await import(path.join(SERVER, "src/worktrees.ts"));
const { IncidentStore } = await import(path.join(SERVER, "src/incident-store.ts"));
const { RuntimeCredentialStore } = await import(path.join(SERVER, "src/runtime-credentials.ts"));
const { RuntimeProfileStore } = await import(path.join(SERVER, "src/runtime-profiles.ts"));
const { ImStore } = await import(path.join(SERVER, "src/im/im-store.ts"));
const { SecretBox } = await import(path.join(SERVER, "src/im/secret-box.ts"));
const { AccessStore } = await import(path.join(SERVER, "src/access-store.ts"));
const require = createRequire(path.join(SERVER, "package.json"));
const { Client } = await import(require.resolve("@modelcontextprotocol/sdk/client/index.js"));
const { StreamableHTTPClientTransport } = await import(
  require.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js")
);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ago = (ms) => new Date(Date.now() - ms).toISOString();

/**
 * 前几天的某个钟点（按演示 Server 的时区；screens.mjs 让截图用的 Chrome 用同一个时区）：
 * 截图里的「昨天 16:20」「前天」落在哪一天不随截图的时刻变
 */
function dayAt(daysAgo, hour, minute) {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hour, minute, 0, 0);
  return date;
}

/**
 * 今天早些时候的几条：从 4 小时前起按 offsets（分钟）往后排；凌晨截图时排不进今天，就整体压到零点之后，
 * 不跨到昨天去
 */
function todayTimes(offsets) {
  const now = Date.now();
  const start = Math.max(now - 4 * HOUR, dayAt(0, 0, 5).getTime());
  const last = Math.max(...offsets) * MINUTE;
  const room = Math.max(now - 5 * MINUTE - start, 0);
  const scale = last > room ? room / last : 1;
  return offsets.map((offset) => new Date(start + offset * MINUTE * scale));
}

/* ---------------- 演示数据 ---------------- */

/** 当前身份（截图时网页以这个身份进入）；房主 */
export const OWNER = "荣顶";

const AGENTS = {
  claude: { provider: "claude", persona: "架构设计与代码 review" },
  "claude-2": { provider: "claude", persona: "前端页面与交互" },
  "claude-3": { provider: "claude", persona: "补测试与回归检查", concurrent: true },
  "claude-4": { provider: "claude", persona: "文档与小改动" },
  codex: { provider: "codex", persona: "写代码、修 bug、补测试" },
  "codex-2": { provider: "codex", persona: "运维脚本与环境巡检" },
  "codex-3": { provider: "codex", persona: "查资料与方案对比" },
  "codex-4": { provider: "codex", persona: "页面走查与截图" },
  // 别的运行时：飞书群房间里和 claude、codex 一起在线
  grok: { provider: "grok", persona: "整理需求和待确认事项" },
  gemini: { provider: "gemini", persona: "多语言文案与翻译" },
  // 周屿电脑上的 Agent：从别的电脑接进来，不是本机 Agent，成员栏里没有「本机」标记
  "zhou-codex": { provider: "codex", persona: "周屿的电脑 · 接口联调", remote: true },
  "zhou-codex-2": { provider: "codex", persona: "周屿的电脑 · 跑 E2E 测试", remote: true },
};

/** 房间：名字、在线成员（人和 Agent）、离线的人；pinned 置顶 */
const ROOMS = [
  {
    id: "web",
    workspace: true,
    lead: "claude",
    pinned: true,
    humans: ["周屿"],
    offline: ["陈默"],
    // 成员栏里后上线的排在前面：倒着写，显示出来同类的挨在一起，周屿的两个在最后
    agents: [
      "zhou-codex-2",
      "zhou-codex",
      "codex-4",
      "codex-3",
      "codex-2",
      "codex",
      "claude-4",
      "claude-3",
      "claude-2",
      "claude",
    ],
  },
  { id: "design", pinned: true, humans: ["周屿"], agents: ["claude"] },
  // 还没有聊天记录的房间：截「提及成员」弹窗用，弹窗背后是空白
  { id: "api", humans: ["周屿"], agents: ["codex", "codex-2", "claude-4", "claude"] },
  { id: "infra", humans: [], agents: ["codex-2"] },
  { id: "release", humans: ["陈默"], agents: [] },
  { id: "general", humans: ["周屿"], agents: ["claude"] },
  // 绑了飞书群的房间：用群名建的，侧栏归进「飞书」组；群里的消息在启动前写好（见 seedFeishu）。
  // 群里同步来的人是房间的访客、不在线；在线的是房间里的 Agent 和 Hive 成员
  {
    id: "checkout-group",
    name: "结算改版项目群",
    lead: "claude",
    humans: ["陈默", "周屿"],
    // 成员栏里后进房间的排在前面；claude 和两个人在群消息写进来时就在房间里（见 seedFeishu），排在这些 Agent 后面
    agents: ["claude", "claude-2", "claude-3", "codex", "codex-2", "codex-3", "grok", "gemini"],
    feishu: { chatId: "oc_demo_checkout", timeline: checkoutTimeline },
  },
  {
    id: "support-group",
    name: "客服反馈群",
    lead: "claude-4",
    humans: [],
    agents: ["codex-4", "claude-4"],
    feishu: { chatId: "oc_demo_support", timeline: supportTimeline, read: true },
  },
  {
    id: "ops-daily-group",
    name: "运营日报群",
    lead: "codex-3",
    humans: ["陈默"],
    agents: ["codex-3"],
    feishu: { chatId: "oc_demo_ops", timeline: opsTimeline },
  },
  {
    id: "vendor-group",
    name: "供应商对接群",
    lead: "claude",
    humans: [],
    agents: ["claude"],
    feishu: { chatId: "oc_demo_vendor", timeline: vendorTimeline, read: true },
  },
];
const ARCHIVED_ROOMS = ["promo-618"];

/** 演示用 Agent CLI：版本、最新版、安装位置（相对临时 HOME） */
const CLIS = [
  // 你自己装的 pi（provider picli）：向导里紧跟在内置的 Bee 后面
  {
    command: "pi",
    pkg: "@earendil-works/pi-coding-agent",
    version: "1.10.0",
    latest: "1.10.0",
  },
  {
    command: "claude",
    pkg: "@anthropic-ai/claude-code",
    version: "2.1.283 (Claude Code)",
    latest: "2.1.328",
  },
  { command: "codex", pkg: "@openai/codex", version: "codex-cli 0.162.1", latest: "0.170.0" },
  {
    command: "copilot",
    pkg: "@github/copilot",
    version: "GitHub Copilot CLI 1.0.114.",
    latest: "1.0.114",
  },
  { command: "opencode", pkg: "opencode-ai", version: "1.19.6", latest: "1.19.6" },
  {
    command: "omp",
    pkg: "@oh-my-pi/pi-coding-agent",
    version: "omp/18.15.0",
    latest: "19.0.0",
    bun: true,
  },
  {
    command: "gemini",
    pkg: "@google/gemini-cli",
    version: "0.21.3",
    latest: "0.23.0",
  },
  // agy 不在 npm 上：官方脚本装成 ~/.local/bin 里的单个程序
  { command: "agy", version: "1.6.2", native: true },
  // grok 官方脚本：程序本体在 ~/.grok/downloads，~/.grok/bin/grok 是指向它的软链
  {
    command: "grok",
    pkg: "@xai-official/grok",
    version: "grok 1.0.98 (11c359439e88)",
    latest: "1.0.98",
    native: ".grok",
  },
  // Qoder 两个版本的官方脚本：程序本体在 ~/.qoder(-cn)/bin/<命令>/<命令>-<版本>，~/.local/bin 里是软链
  {
    command: "qodercli",
    pkg: "@qoder-ai/qodercli",
    version: "1.1.106",
    latest: "1.1.106",
    native: { real: ".qoder/bin/qodercli/qodercli-1.1.106", bin: ".local/bin" },
  },
  {
    command: "qoderclicn",
    pkg: "@qodercn-ai/qoderclicn",
    version: "1.1.106",
    latest: "1.1.106",
    native: { real: ".qoder-cn/bin/qoderclicn/qoderclicn-1.1.106", bin: ".local/bin" },
  },
  // Kimi Code 官方脚本：~/.kimi-code/bin/kimi 是单个程序
  {
    command: "kimi",
    pkg: "@moonshot-ai/kimi-code",
    version: "2.9.0",
    latest: "2.9.0",
    native: { real: ".kimi-code/bin/kimi", bin: ".kimi-code/bin" },
  },
  { command: "dsh", pkg: "@deepseek-ai/dsh", version: "0.2.2-rc.5", latest: "0.2.2-rc.5" },
  // 比 Hive 能接的最低版本（0.16.0）旧：向导里放进「版本太旧」，设置里写明要升级
  { command: "qwen", pkg: "@qwen-code/qwen-code", version: "0.14.2", latest: "0.29.4" },
  // 跑不起来：npm 装的垫片指向的 Node 没了（换过 Node 版本常见），`--version` 报错退出。向导里在「第三方 CLI」
  // 占满一行、写明路径和原因、给「去修复」；设置里标「装了但跑不起来」、给「重新安装」
  {
    command: "codebuddy",
    pkg: "@tencent-ai/codebuddy-code",
    version: "2.189.0",
    latest: "2.189.0",
    broken: "env: node: No such file or directory",
  },
  { command: "mcode", pkg: "@minimax-ai/code", version: "0.8.4", latest: "0.8.4" },
  {
    command: "hermes",
    version: "Hermes Agent v0.23.6",
    native: { real: ".local/bin/hermes", bin: ".local/bin" },
  },
  // Kiro CLI 官方脚本：~/.local/bin/kiro-cli 是单个程序（不在 npm 上）
  {
    command: "kiro-cli",
    version: "kiro-cli 3.8.2",
    native: { real: ".local/bin/kiro-cli", bin: ".local/bin" },
  },
  // OpenClaw 没装：向导里在「未安装」那组，右边给「安装」
];

/** claude 在 #design 交付的规范（附件） */
const PRICE_SPEC = `# 结算页金额显示规范

## 存储与计算

- 金额一律按**分**存成整数，计算过程中不出现小数。
- 只在显示时格式化，接口返回的也是分。

## 显示

| 场景 | 示例 | 写法 |
| --- | --- | --- |
| 普通金额 | ¥1,299.00 | \`formatPrice(129900)\` |
| 优惠、退款 | -¥20.00 | 负号放在货币符号前 |
| 免费 | ¥0.00 | 不写成「免费」，避免和活动文案混淆 |

- 千分位和货币符号统一用 \`Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" })\`。
- 移动端和 PC 端共用 \`src/checkout/price.ts\` 里的 \`formatPrice\`，不各自手拼。

## 舍入

- 优惠分摊到每件商品时按分四舍五入，差额记到最后一件，合计和订单服务一致。

## 现在有出入的地方

1. 移动端结算页手拼「¥」+ \`toFixed(2)\`，没有千分位。
2. 订单详情页的优惠显示成「- ¥20」，少了小数位。
`;

/** claude-3 交回的回归测试说明（附件） */
const RATE_LIMIT_REPORT = `# 登录限流回归测试

| 用例 | 结果 |
| --- | --- |
| 同一手机号 1 分钟内第 6 次返回 429 和剩余秒数 | 通过 |
| 换一个手机号不受影响 | 通过 |
| 1 分钟后恢复 | 通过 |
| 并发 20 个请求只放行 5 个 | 通过 |
| 429 响应带 Retry-After | 通过 |
| 登录成功不清零计数 | 通过 |
`;

/** codex-4 走查过的页面（附件） */
const WALKTHROUGH_CSV =
  '页面,金额示例,问题\n首页,"¥1,299.00",\n购物车,"¥1,656.00",\n移动端结算页,¥1636.00,没有千分位\n订单详情页,- ¥20,少了小数位\n';

/* ---------------- 临时 HOME 里的演示仓库与假 CLI ---------------- */

/** 提交人：演示成员的名字；邮箱用不存在的域名 */
const EMAILS = { 周屿: "zhouyu" };

/** 以 author 的名义跑 git；age 给了就把提交时间落在 age 以前（代码面板「最近提交」显示「N 小时前」） */
function gitAs(cwd, author, age, ...args) {
  const email = `${EMAILS[author] ?? author}@example.invalid`;
  const date = age === undefined ? {} : { GIT_AUTHOR_DATE: ago(age), GIT_COMMITTER_DATE: ago(age) };
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: author,
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: author,
      GIT_COMMITTER_EMAIL: email,
      ...date,
    },
  }).trim();
}

const git = (cwd, ...args) => gitAs(cwd, "codex", undefined, ...args);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** 写好几份文件，以 author 的名义提交在 age 以前 */
function commit(cwd, author, message, age, files) {
  for (const [file, content] of Object.entries(files)) write(path.join(cwd, file), content);
  gitAs(cwd, author, age, "add", ".");
  gitAs(cwd, author, age, "commit", "-q", "-m", message);
}

/** 演示仓库的代码：结算页金额。代码和注释用英文，中英文截图里都不用换字 */
const PRICE_V1 = "export const formatPrice = (cents: number) => `¥${(cents / 100).toFixed(2)}`;\n";
const PRICE = `const yuan = new Intl.NumberFormat("zh-CN", { style: "currency", currency: "CNY" });

/** Amounts are integer cents; format only for display. */
export function formatPrice(cents: number): string {
  return yuan.format(cents / 100);
}

/** Spread an order-level discount across items, in proportion to price. */
export function splitDiscount(prices: number[], discount: number): number[] {
  const total = prices.reduce((sum, price) => sum + price, 0);
  return prices.map((price) => Number(((discount * price) / total).toFixed(2)));
}

/** What the customer pays, in cents. */
export function orderTotal(prices: number[], discount: number): number {
  const shares = splitDiscount(prices, discount);
  return prices.reduce((sum, price, index) => sum + price - shares[index], 0);
}
`;
/** codex 在 price-rounding 任务线上先按「统一按分四舍五入」写的草稿（未提交） */
const PRICE_DRAFT = PRICE.replace(
  `/** Spread an order-level discount across items, in proportion to price. */
export function splitDiscount(prices: number[], discount: number): number[] {
  const total = prices.reduce((sum, price) => sum + price, 0);
  return prices.map((price) => Number(((discount * price) / total).toFixed(2)));
}`,
  `/** Spread an order-level discount across items in whole cents; the last item takes the remainder. */
export function splitDiscount(prices: number[], discount: number): number[] {
  const total = prices.reduce((sum, price) => sum + price, 0);
  const shares = prices.map((price) => Math.round((discount * price) / total));
  const rest = discount - shares.reduce((sum, share) => sum + share, 0);
  shares[shares.length - 1] += rest;
  return shares;
}`,
);
/** codex 提交的复现测试 */
const PRICE_TEST = `import { describe, expect, it } from "vitest";
import { orderTotal, splitDiscount } from "./price";

const cart = [1999, 2999, 4999];

describe("splitDiscount", () => {
  it("keeps every share in whole cents", () => {
    for (const share of splitDiscount(cart, 1000)) expect(Number.isInteger(share)).toBe(true);
  });

  it("adds up to the discount exactly", () => {
    const shares = splitDiscount(cart, 1000);
    expect(shares.reduce((sum, share) => sum + share, 0)).toBe(1000);
  });
});

describe("orderTotal", () => {
  it("matches the order service", () => {
    expect(orderTotal(cart, 1000)).toBe(8997);
  });
});
`;

/** main 上的历史：几位成员各提交过，代码面板「最近提交」里看得到不同的人和时间 */
function createRepository() {
  const repo = path.join(HOME, "work/web");
  fs.mkdirSync(repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "commit.gpgsign", "false");
  commit(repo, "周屿", "chore: 初始化项目", 21 * DAY, {
    "README.md": "# web\n\n演示仓库。\n",
    "package.json": `${JSON.stringify({ name: "web", private: true, scripts: { test: "vitest run" } }, null, 2)}\n`,
    "src/checkout/price.ts": PRICE_V1,
  });
  commit(repo, "claude", "feat(checkout): 结算接口按 v2 字段返回金额（单位：分）", 26 * HOUR, {
    "src/checkout/price.ts": PRICE,
    "src/checkout/api.ts": `export interface CheckoutV2 {\n  items: { sku: string; price: number; quantity: number }[];\n  discount: number;\n  total: number;\n}\n`,
  });
  commit(repo, "codex-2", "ci: 预发部署前先跑订单服务冒烟测试", 20 * HOUR, {
    ".github/workflows/staging.yml": `name: staging\non: workflow_dispatch\njobs:\n  smoke:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - run: pnpm test -- src/checkout\n`,
  });
  commit(repo, "claude-4", "docs: 补充结算流程和错误码说明", 6 * HOUR, {
    "docs/checkout.md":
      "# Checkout\n\n1. Cart → 2. Confirm order → 3. Pay\n\n| Code | Meaning |\n| --- | --- |\n| 409 | Price changed, reload the cart |\n",
  });
  return repo;
}

/** 假的 Agent CLI：一个只会打印版本号的脚本，按 npm 全局安装（bun 安装、官方脚本安装）的目录结构放好 */
function createFakeClis() {
  const dirs = new Set();
  for (const cli of CLIS) {
    if (cli.native === ".grok") {
      const real = path.join(HOME, ".grok/downloads/grok-1.0.98-macos-aarch64");
      write(real, `#!/bin/sh\necho "${cli.version}"\n`);
      fs.chmodSync(real, 0o755);
      const bin = path.join(HOME, ".grok/bin");
      fs.mkdirSync(bin, { recursive: true });
      fs.symlinkSync(real, path.join(bin, cli.command));
      dirs.add(bin);
      continue;
    }
    if (typeof cli.native === "object") {
      const real = path.join(HOME, cli.native.real);
      write(real, `#!/bin/sh\necho "${cli.version}"\n`);
      fs.chmodSync(real, 0o755);
      const bin = path.join(HOME, cli.native.bin);
      fs.mkdirSync(bin, { recursive: true });
      const link = path.join(bin, cli.command);
      if (link !== real) fs.symlinkSync(real, link);
      dirs.add(bin);
      continue;
    }
    if (cli.native) {
      const bin = path.join(HOME, ".local/bin");
      write(path.join(bin, cli.command), `#!/bin/sh\necho "${cli.version}"\n`);
      fs.chmodSync(path.join(bin, cli.command), 0o755);
      dirs.add(bin);
      continue;
    }
    const prefix = path.join(HOME, cli.bun ? ".bun" : ".npm-global");
    const real = cli.bun
      ? path.join(prefix, "install/global/node_modules", cli.pkg, "bin", cli.command)
      : path.join(prefix, "lib/node_modules", cli.pkg, "bin", `${cli.command}.js`);
    write(
      real,
      cli.broken
        ? `#!/bin/sh\necho "${cli.broken}" >&2\nexit 127\n`
        : `#!/bin/sh\necho "${cli.version}"\n`,
    );
    fs.chmodSync(real, 0o755);
    const bin = path.join(prefix, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.symlinkSync(real, path.join(bin, cli.command));
    dirs.add(bin);
    // 包管理器也放一个假的：升级按钮要找到安装它的 npm / bun 才出现（演示环境不会真的去升级）
    const manager = path.join(bin, cli.bun ? "bun" : "npm");
    if (!fs.existsSync(manager)) {
      write(manager, "#!/bin/sh\necho 10.9.0\n");
      fs.chmodSync(manager, 0o755);
    }
  }
  return [...dirs];
}

/* ---------------- 启动前直接写进数据库的部分 ---------------- */

/** 已合入可清理的任务目录；还在做的那条由 codex 在对话里经 MCP 建（见 playScenario），才会显示「有任务占用」 */
async function seedWorktrees(database, repo) {
  const room = "web";
  const codex = database.upsertParticipant({ roomId: room, username: "codex", type: "agent" });
  const manager = new WorktreeManager({ database, activeInvocations: () => [] });
  // 演示手动确认清理，保留已合入的示例和提醒。
  manager.setAutoCleanup(room, false);
  const merged = await manager.create(repo, codex, OWNER, [], { slug: "coupon-negative" });
  commit(merged.worktree.path, "codex", "fix: 优惠券叠加后金额不再变负", 3 * HOUR + 20 * MINUTE, {
    "src/checkout/coupon.ts":
      "export const applyCoupon = (total: number, off: number) => Math.max(0, total - off);\n",
  });
  // claude review 过后合入 main
  gitAs(
    repo,
    "claude",
    3 * HOUR,
    "merge",
    "-q",
    "--no-ff",
    "-m",
    "Merge feat/codex-coupon-negative",
    merged.worktree.branch,
  );
  // 这条已经做完：codex 之后的新任务不再沿用这个目录
  database.connection().prepare("DELETE FROM managed_worktree_focus").run();

  return { merged: merged.worktree };
}

/**
 * 白板：进展里能看到在做、卡住了、做完待验收、标灰（超过 1 天没更新）、已合入和里程碑。
 * 时间在写完后统一改到过去（见 backdate），界面显示「N 分钟前」。
 */
function seedWhiteboard(database, repo, worktrees) {
  const room = "web";
  const author = (name) =>
    database.upsertParticipant({ roomId: room, username: name, type: "agent" });
  const entries = [
    {
      by: "codex",
      age: 40 * MINUTE,
      input: {
        key: "price-rounding",
        slot: "blocked",
        summary: "结算页舍入口径等荣顶三选一，确认后 30 分钟内可提测",
        repo: "web",
        branch: "feat/codex-price-rounding",
      },
    },
    {
      by: "codex",
      age: 6 * MINUTE,
      input: {
        key: "mobile-price-format",
        slot: "in_progress",
        summary: "移动端结算页金额格式对齐 PC：千分位加货币符号",
      },
    },
    {
      by: "claude",
      age: 66 * MINUTE,
      input: {
        key: "login-rate-limit",
        slot: "ready",
        summary: "登录接口限流做完了，等 review",
        repo: "web",
        branch: "feat/claude-login-rate-limit",
      },
    },
    {
      by: "claude-4",
      age: 2 * DAY + 3 * HOUR,
      input: {
        key: "home-analytics-sdk",
        slot: "in_progress",
        summary: "首页埋点迁移到新 SDK",
      },
    },
    {
      by: "codex",
      age: 3 * HOUR,
      input: {
        key: "coupon-negative",
        slot: "ready",
        summary: "优惠券叠加后金额变负的问题修好了",
        repo: "web",
        branch: worktrees.merged.branch,
      },
    },
    {
      by: "codex-2",
      age: 20 * HOUR,
      input: {
        key: "release-v2-3-check",
        slot: "milestone",
        summary: "v2.3 发布检查清单过完了，预发环境巡检正常",
      },
    },
    {
      by: "claude",
      age: 26 * HOUR,
      input: {
        key: "checkout-api-contract",
        slot: "milestone",
        summary: "结算接口契约定稿，前后端按 v2 字段联调",
      },
    },
  ];
  const ages = new Map();
  for (const { by, age, input } of entries) {
    const { entry } = database.upsertWhiteboardEntry(author(by), input);
    ages.set(entry.id, age);
  }
  const db = database.connection();
  const update = db.prepare(
    "UPDATE whiteboard_entries SET created_at = ?, updated_at = ? WHERE id = ?",
  );
  for (const [id, age] of ages) update.run(ago(age), ago(age), id);
  void repo;
}

/**
 * 故障面板：升级给人、待处理、修复中、已解决各一张「我们的问题」，一张外部原因，再加一条待批准的规则提议。
 * IncidentStore 用可拨的时钟写，出现时间、派修时间直接落在过去。
 */
function seedIncidents(database) {
  let clock = Date.now();
  const store = new IncidentStore(database.connection(), () => clock);
  const at = (age) => {
    clock = Date.now() - age;
    return new Date(clock).toISOString();
  };
  const record = (occurrence, ages) => {
    let incident;
    for (const age of ages) {
      const time = at(age);
      incident = store.record({
        ...occurrence,
        sample: { ...occurrence.sample, at: time },
      }).incident;
    }
    return incident;
  };
  const dispatch = (incident, attempt, agentName, age, outcome, reason) => {
    at(age);
    const item = store.addDispatch({
      incidentId: incident.id,
      attempt,
      roomId: "web",
      agentName,
    });
    if (outcome !== "pending") {
      at(age - 20 * MINUTE);
      store.updateDispatch(item.id, { outcome, reason });
    }
  };

  const stale = record(
    {
      origin: "internal",
      source: "invocation",
      fingerprint: "invocation:invocation.stale:codex",
      title: "codex · Bridge 报告这一轮已结束，Server 还在等它的结果",
      sample: {
        roomId: "web",
        agentName: "codex",
        provider: "codex",
        detail:
          "Bridge 报告这一轮已结束，Server 还在等它的结果；超过 10 分钟没有新进展，已标为卡住",
      },
    },
    [9 * HOUR, 6 * HOUR, 5 * HOUR, 3 * HOUR, 2 * HOUR, 70 * MINUTE, 50 * MINUTE],
  );
  dispatch(stale, 1, "claude", 5 * HOUR, "failed", "调用超时，没交修复");
  dispatch(stale, 2, "claude", 2 * HOUR, "failed", "修复合入后同一种错误又出现");
  at(50 * MINUTE);
  store.update(stale.id, {
    status: "escalated",
    failedAttempts: 2,
    noteText: { key: "incident.note.escalatedAttempts", params: { count: 2 } },
  });

  record(
    {
      origin: "internal",
      source: "server",
      fingerprint: "server:TypeError:worktrees.ts:listWorktrees",
      title: "TypeError: Cannot read properties of undefined (reading 'branch')",
      sample: {
        roomId: "web",
        route: "GET /api/local/worktrees/:roomId",
        detail: "Cannot read properties of undefined (reading 'branch')",
        stack:
          "TypeError: Cannot read properties of undefined (reading 'branch')\n    at listWorktrees (apps/server/src/worktrees.ts)\n    at handler (apps/server/src/local-routes.ts)",
      },
    },
    [4 * HOUR, 2 * HOUR],
  );

  const scroll = record(
    {
      origin: "internal",
      source: "web",
      fingerprint: "web:error:TypeError:message-list.tsx",
      title: "TypeError: Cannot read properties of null (reading 'scrollTop')",
      sample: {
        roomId: "web",
        detail: "Cannot read properties of null (reading 'scrollTop')",
        stack:
          "TypeError: Cannot read properties of null (reading 'scrollTop')\n    at onScroll (message-list.tsx)",
      },
    },
    [3 * HOUR, 2 * HOUR, 90 * MINUTE],
  );
  dispatch(scroll, 1, "claude", 85 * MINUTE, "pending");
  store.update(scroll.id, { status: "fixing" });

  const time = record(
    {
      origin: "internal",
      source: "server",
      fingerprint: "server:RangeError:schedules.ts:nextRun",
      title: "RangeError: Invalid time value",
      sample: {
        roomId: "infra",
        route: "POST /api/rooms/:roomId/schedules",
        detail: "Invalid time value",
      },
    },
    [DAY + 5 * HOUR, DAY + 4 * HOUR, DAY + 2 * HOUR],
  );
  at(20 * HOUR);
  store.update(time.id, { status: "resolved", resolvedAt: new Date(clock).toISOString() });

  record(
    {
      origin: "external",
      source: "invocation",
      fingerprint: "invocation:bridge.upstreamExhausted:codex-2",
      title: "codex-2 · 上游模型服务出错：503 Service Unavailable",
      sample: {
        roomId: "infra",
        agentName: "codex-2",
        provider: "codex",
        detail: "上游模型服务出错：503 Service Unavailable（已自动重试 3 次）",
      },
    },
    [5 * HOUR, 3 * HOUR, 40 * MINUTE, 18 * MINUTE],
  );

  at(30 * MINUTE);
  store.addProposal({
    roomId: "web",
    agentName: "claude",
    text: "改动 WebSocket 事件的格式前，先跑 protocol 和 web 的全量测试",
    reason: "上次只跑了 server 测试，网页收到新事件后报协议校验失败",
  });
}

/** #结算改版项目群 里另一个机器人（群里别的智能体，消息标「机器人」） */
const FEISHU_BOT = "日报助手";

/**
 * 结算改版项目群的消息：前天、昨天、今天各一段，有折起来的闲聊、@ 房主的、房主自己在群里说的、
 * 群里另一个机器人发的日报，以及群里 @claude 问的一句和它的回复（回复推回群里）。
 * kind：chatter 闲聊（折叠）、passive 只同步不派活、bot 群里别的机器人、ask 群里 @机器人 派的活、reply Agent 的回复
 */
function checkoutTimeline() {
  const today = todayTimes([0, 2, 4, 9, 11, 40, 43, 47, 50]);
  return [
    {
      at: dayAt(2, 17, 40),
      who: "林晓",
      kind: "chatter",
      text: "设计稿 v3 评审过了，明天开始切图",
    },
    { at: dayAt(2, 17, 43), who: "王磊", kind: "chatter", text: "接口 v2 的字段我今晚定稿" },
    { at: dayAt(2, 17, 46), who: "赵一", kind: "chatter", text: "收到" },
    { at: dayAt(1, 15, 48), who: "林晓", kind: "chatter", text: "优惠券那一栏的新稿放群公告了" },
    { at: dayAt(1, 15, 52), who: "赵一", kind: "chatter", text: "好，我按新稿补用例" },
    {
      at: dayAt(1, 16, 20),
      who: "王磊",
      kind: "passive",
      text: `@${OWNER} 订单详情页的优惠前端定了吗？现在显示成「- ¥20」`,
    },
    {
      at: dayAt(1, 16, 31),
      who: OWNER,
      kind: "passive",
      text: "定了：统一按分存，显示时才格式化，负号放在 ¥ 前面。规范我让 claude 整理好发群里。",
    },
    {
      at: dayAt(1, 18, 0),
      who: FEISHU_BOT,
      kind: "bot",
      text: "【结算改版日报】联调环境已就绪，接口 v2 字段已定稿；待确认：订单详情页优惠的显示格式。",
    },
    { at: today[0], who: "孙悦", kind: "chatter", text: "早，站会改到 10 点半" },
    { at: today[1], who: "林晓", kind: "chatter", text: "好" },
    { at: today[2], who: "赵一", kind: "chatter", text: "测试环境的数据刷好了" },
    { at: today[3], who: "王磊", kind: "chatter", text: "接口文档更新了，链接在群公告" },
    { at: today[4], who: "林晓", kind: "chatter", text: "👍" },
    {
      at: today[5],
      who: "王磊",
      kind: "ask",
      text: "@claude 结算接口 v2 里的 discount 是按分还是按元？结算页和订单详情页的写法不一样",
    },
    {
      at: today[6],
      who: "claude",
      kind: "reply",
      text: "按分。`CheckoutV2` 的 discount、total 都是整数分，前端只在显示时用 formatPrice 格式化。订单详情页的「- ¥20」是手拼的，改法写在金额显示规范里，已经交给 claude-2 在改。",
    },
    { at: today[7], who: "赵一", kind: "chatter", text: "那测试用例也按分写" },
    { at: today[8], who: "林晓", kind: "chatter", text: "接口文档里写的「元」我来改" },
  ];
}

/** 客服反馈群：几句闲聊，群里 @claude-4 让它整理常见问题，它回了一句 */
function supportTimeline() {
  return [
    { at: dayAt(1, 10, 12), who: "刘佳", kind: "chatter", text: "今天问优惠券的特别多" },
    { at: dayAt(1, 10, 15), who: "何静", kind: "chatter", text: "我先记一下都问了什么" },
    {
      at: dayAt(1, 14, 2),
      who: "何静",
      kind: "ask",
      text: "@claude-4 把今天问得最多的优惠券问题整理成三条常见问题",
    },
    {
      at: dayAt(1, 14, 6),
      who: "claude-4",
      kind: "reply",
      text: "整理好了：叠加顺序、过期券、退款退券各一条，草稿放在群公告里。",
    },
  ];
}

/** 运营日报群：群里另一个机器人每天发的日报，加一句闲聊（侧栏带未读） */
function opsTimeline() {
  return [
    {
      at: dayAt(0, 9, 0),
      who: "数据播报",
      kind: "bot",
      text: "【运营日报】昨日下单 1,284 笔，转化率 3.6%，优惠券核销 412 张。",
    },
    { at: dayAt(0, 9, 5), who: "吴桐", kind: "chatter", text: "转化率比上周高了" },
  ];
}

/** 供应商对接群：两句闲聊和一句 @ 房主的（排序看这句的时间） */
function vendorTimeline() {
  return [
    { at: dayAt(2, 11, 20), who: "郑凯", kind: "chatter", text: "新包装的样品周三寄到" },
    { at: dayAt(2, 11, 24), who: "高远", kind: "chatter", text: "收到，到了我拍照发群里" },
    { at: dayAt(2, 11, 40), who: "郑凯", kind: "passive", text: `@${OWNER} 报价单发你邮箱了` },
  ];
}

/**
 * 飞书群：一个连着的飞书机器人（演示用的假驱动，见 DEMO_FEISHU）在几个群里，每个群绑一个房间，群里的消息直接写进房间。
 * 群里的人是房间里的访客；群里说过「会同步」、补过历史都记上，Server 起来后不往群里发任何东西。
 * 返回每条消息的时间，backdate 时按它改
 */
function seedFeishu(database, keyPath) {
  const store = new ImStore(database.connection(), SecretBox.open(keyPath));
  const groups = ROOMS.filter((room) => room.feishu);
  const connection = store.createConnection({
    roomId: groups[0].id,
    channel: "feishu",
    ownerName: OWNER,
    ownerActorId: "ou_demo_owner",
    label: "SuperHive",
    config: { appId: "cli_demo" },
    secret: "demo",
  });
  const VIA = {
    chatter: { channel: "feishu", passive: true, chatter: true },
    passive: { channel: "feishu", passive: true },
    bot: { channel: "feishu", passive: true, bot: true },
    ask: { channel: "feishu" },
  };
  const access = new AccessStore(database.connection());
  const times = new Map();
  for (const room of groups) {
    const { chatId, timeline } = room.feishu;
    store.upsertGroup({
      connectionId: connection.id,
      chatId,
      name: room.name,
      status: "bound",
      roomId: room.id,
      syncedName: room.name,
    });
    store.kvSet(connection.id, `backfill:${chatId}`, new Date().toISOString());
    store.kvSet(connection.id, `chatType:${chatId}`, "group");

    const members = new Map();
    const member = (name) => {
      if (!members.has(name)) {
        const type = AGENTS[name] ? "agent" : "human";
        members.set(name, database.upsertParticipant({ roomId: room.id, username: name, type }));
      }
      return members.get(name);
    };
    // 房间里的 Hive 成员早就在：先记进房间（上线由 playScenario 照常连进来）
    for (const name of room.humans) member(name);
    let ask;
    for (const item of timeline()) {
      const { message } = database.createMessage(member(item.who), {
        content: item.text,
        clientMessageId: randomUUID(),
        ...(VIA[item.kind] ? { via: VIA[item.kind] } : {}),
        ...(item.kind === "reply" ? { parentMessageId: ask.id } : {}),
      });
      times.set(message.id, item.at.getTime());
      if (item.kind === "ask") ask = message;
      if (item.kind === "reply") {
        const { invocation } = database.createInvocation({
          message: ask,
          agent: member(item.who),
          status: "queued",
        });
        database.updateInvocation(invocation.id, {
          status: "completed",
          replyMessageId: message.id,
          receivedAt: ask.createdAt,
          startedAt: ask.createdAt,
          finishedAt: message.createdAt,
        });
      }
    }
    // 群里的人和群里的机器人是房间的访客（和 Server 把群成员记进房间时一样，有一个不过期的访客会话），不在线
    for (const [name, participant] of members) {
      if (name === OWNER || AGENTS[name] || room.humans.includes(name)) continue;
      access.createExternalSession(room.id, name);
      database.setParticipantStatus(participant.id, "offline");
    }
    // 房主看过的群：侧栏不带未读
    if (room.feishu.read)
      database.advanceReadPositions(
        "owner",
        { [room.id]: database.latestSeq(room.id) },
        new Date().toISOString(),
      );
  }
  return times;
}

/**
 * 演示用的飞书驱动：连接一起来就报「已连接」，发出去的都丢掉，不联网、不扫码。
 * 没有补历史、查群名这些接口，Server 也就不去补、不去改名
 */
/**
 * 按张图切换的演示状态：screens.mjs 截每张图前经控制口（见文件末尾）整份换掉，没写的项回到默认。
 * imUpgrade：飞书连接缺一项扫码能力（卡片按钮），状态栏标「可更新授权」；只有截这一项的那张图打开
 */
const demoState = { imUpgrade: false };

const DEMO_FEISHU = {
  channel: "feishu",
  maxTextLength: 4000,
  richTextLength: 8000,
  capabilitiesFor: () => (demoState.imUpgrade ? ["cardCallbacks"] : []),
  login: async () => {
    throw new Error("演示环境不扫码");
  },
  createTransport: () => ({
    async start(events) {
      events.onStatus("connected");
    },
    sendText: async () => undefined,
    sendRich: async () => undefined,
    close: async () => undefined,
  }),
};

function seedDatabase(databasePath, repo) {
  const database = new HiveDatabase(databasePath);
  for (const room of ROOMS) {
    if (!database.getRoom(room.id))
      database.createRoom({ id: room.id, name: room.name, createdBy: OWNER });
    database.updateRoom(room.id, {
      ...(room.workspace ? { workspace: repo } : {}),
      ...(room.lead ? { leadAgent: room.lead } : {}),
    });
    // 离线成员：来过这个房间，现在不在
    for (const name of room.offline ?? [])
      database.setParticipantStatus(
        database.upsertParticipant({ roomId: room.id, username: name, type: "human" }).id,
        "offline",
      );
  }
  // 除了周屿的两个，其余 Agent 都是这台电脑上的本机 Agent（进程是假的，见 buildApp 的 localAgents.spawn）：
  // 本机 Agent 才能建任务目录，成员栏里也和平时一样显示本机管理入口
  for (const [name, agent] of Object.entries(AGENTS).filter(([, agent]) => !agent.remote))
    database.createLocalAgent({
      name,
      provider: agent.provider,
      access: "workspace",
      cwd: repo,
      model: null,
    });
  for (const id of ARCHIVED_ROOMS) {
    database.createRoom({ id, createdBy: OWNER });
    database.updateRoom(id, { archived: true });
  }
  database.setSetting(
    "room-pins",
    JSON.stringify(ROOMS.filter((room) => room.pinned).map((room) => room.id)),
  );
  // 演示房间已有成员，按已读当前版本处理，避免更新提示遮住截图中的成员栏和终端。
  database.setSetting("whats-new", require("../../packages/superhive/package.json").version);
  // #web 挂两个子会话：展示最新侧栏子会话折叠树、跨子会话并发执行与右侧成员栏按当前会话隔离。
  const webSessions = {
    coupon: database.createSession("web", "优惠券边界核对"),
    audit: database.createSession("web", "移动端金额走查"),
  };
  return { database, webSessions };
}

/* ---------------- 经真实协议上线的假成员 ---------------- */

class Member {
  constructor(url, token, room, name, type, agent) {
    this.url = url;
    this.token = token;
    this.room = room;
    this.name = name;
    this.type = type;
    this.agent = agent;
    this.events = [];
    this.waiters = new Set();
  }

  async connect() {
    this.socket = new WebSocket(this.url.replace(/^http/, "ws") + "/ws");
    await new Promise((resolve, reject) => {
      this.socket.addEventListener("open", resolve, { once: true });
      this.socket.addEventListener("error", () => reject(new Error(`${this.name} 连不上`)), {
        once: true,
      });
    });
    this.socket.addEventListener("message", (event) => {
      this.events.push(JSON.parse(String(event.data)));
      for (const waiter of this.waiters) waiter();
    });
    this.send({
      type: "participant.join",
      username: this.name,
      participantType: this.type,
      roomId: this.room,
      token: this.token,
      ...(this.agent
        ? {
            provider: this.agent.provider,
            persona: this.agent.persona,
            features: this.agent.concurrent
              ? ["room-sessions", "concurrent-sessions"]
              : ["room-sessions"],
          }
        : {}),
    });
    await this.next((event) => event.type === "room.snapshot");
    // 心跳：不发的话超时后会被当成离线
    this.heartbeat = setInterval(() => this.send({ type: "presence.heartbeat" }), 10_000);
    return this;
  }

  send(event) {
    this.socket.send(JSON.stringify(event));
  }

  next(predicate, timeoutMs = 10_000) {
    const take = () => {
      const index = this.events.findIndex(predicate);
      return index < 0 ? undefined : this.events.splice(index, 1)[0];
    };
    const found = take();
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`${this.name} 等待事件超时`));
      }, timeoutMs);
      const check = () => {
        const event = take();
        if (!event) return;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(event);
      };
      this.waiters.add(check);
    });
  }

  /** 发一条消息，返回服务端存下的那条 */
  async say(content, extra = {}) {
    const clientMessageId = randomUUID();
    this.send({ type: "message.send", clientMessageId, content, ...extra });
    const created = await this.next(
      (event) =>
        event.type === "message.created" && event.message.clientMessageId === clientMessageId,
    );
    return created.message;
  }

  /** Agent：等到被 @ 的那条消息 */
  async mentioned(match) {
    const event = await this.next((item) => item.type === "agent.mentioned" && match(item.message));
    return event.message;
  }

  report(messageId, status, extra = {}) {
    this.send({ type: "invocation.report", messageId, status, ...extra });
  }

  /** 像 Bridge 开工时那样查一下这条任务的工作目录：Server 据此认定它支持安全目录交接，才允许建任务目录 */
  async taskWorkspace(messageId) {
    const response = await fetch(`${this.url}/api/agent/worktree?messageId=${messageId}`, {
      headers: this.agentHeaders(),
    });
    if (!response.ok) throw new Error(`${this.name} 查任务目录失败：${await response.text()}`);
  }

  agentHeaders() {
    return {
      Authorization: `Bearer ${this.token}`,
      "X-Hive-Room": this.room,
      "X-Hive-Agent-Name": this.name,
    };
  }

  /** 像 Agent 交付文件那样先上传附件，返回附件 ID；发消息时带上 attachmentIds */
  async upload(name, content, type) {
    const form = new FormData();
    form.append("file", new Blob([content], { type }), name);
    const response = await fetch(`${this.url}/api/rooms/${this.room}/attachments`, {
      method: "POST",
      headers: this.agentHeaders(),
      body: form,
    });
    if (!response.ok) throw new Error(`${this.name} 上传附件失败：${await response.text()}`);
    return (await response.json()).id;
  }

  async mcp() {
    const transport = new StreamableHTTPClientTransport(new URL(`${this.url}/mcp`), {
      requestInit: { headers: this.agentHeaders() },
    });
    const client = new Client({ name: "hive-docs-demo", version: "0.1.0" });
    await client.connect(transport);
    return client;
  }

  /** 像 Agent 那样调一个 Hive MCP 工具，返回结构化结果 */
  async tool(name, args) {
    const client = await this.mcp();
    try {
      const result = await client.callTool({ name, arguments: args });
      if (result.isError)
        throw new Error(`${this.name} 调 ${name} 失败：${JSON.stringify(result.content)}`);
      return result.structuredContent ?? {};
    } finally {
      await client.close();
    }
  }

  close() {
    clearInterval(this.heartbeat);
    this.socket.close();
  }
}

/** 一段对话：人 @ Agent，Agent 开工、回复或提问；返回各条消息，之后统一改时间 */
async function playScenario(url, token, assets, webSessions) {
  const members = [];
  const join = async (room, name, type) => {
    const member = await new Member(url, token, room, name, type, AGENTS[name]).connect();
    members.push(member);
    return member;
  };
  const timeline = [];
  const at = (message, age) => timeline.push({ id: message.id, age });

  // 先让各房间的成员上线（房主「荣顶」由截图用的网页以这个身份进入，这里只临时代为发言）
  const online = {};
  for (const room of ROOMS) {
    for (const name of room.humans)
      online[`${room.id}:${name}`] = await join(room.id, name, "human");
    for (const name of room.agents)
      online[`${room.id}:${name}`] = await join(room.id, name, "agent");
  }
  const lin = await join("web", OWNER, "human");
  const linOps = await join("infra", OWNER, "human");
  const zhou = online["web:周屿"];
  const codex = online["web:codex"];
  const claude = online["web:claude"];
  const ops = online["infra:codex-2"];

  // web：荣顶要加限流，主 Agent claude 自己写，回归测试用 hive_invoke 派给 claude-3；回执回来后 claude 交付
  const kickoff = await lin.say("登录接口加个限流，同一个手机号 1 分钟最多 5 次。");
  at(kickoff, 95 * MINUTE);
  const kickoffTask = await claude.mentioned((message) => message.id === kickoff.id);
  claude.report(kickoffTask.id, "running");
  const delegated = await claude.tool("hive_invoke", {
    agent: "claude-3",
    task: "给登录限流补回归测试：第 6 次返回 429 和剩余秒数、换个手机号不受影响、1 分钟后恢复。分支 feat/claude-login-rate-limit。",
  });
  const plan = await claude.say("限流我来写；回归测试已经派给 claude-3 并行补，交回后一起给你。", {
    parentMessageId: kickoffTask.id,
  });
  claude.report(kickoffTask.id, "completed", { replyMessageId: plan.id });
  at(plan, 93 * MINUTE);
  const testers = online["web:claude-3"];
  const testTask = await testers.mentioned((message) => message.id === delegated.messageId);
  testers.report(testTask.id, "running");
  const report = await testers.upload("限流回归测试.md", RATE_LIMIT_REPORT, "text/markdown");
  const tested = await testers.say(
    "补好了 6 个用例：第 6 次返回 429 和剩余秒数、换号不受影响、1 分钟后恢复、并发请求不会多放行，全部通过，已推到同一分支。",
    { parentMessageId: testTask.id, attachmentIds: [report] },
  );
  testers.report(testTask.id, "completed", { replyMessageId: tested.id });
  at(tested, 72 * MINUTE);
  const receipt = await claude.mentioned((message) => message.kind === "receipt");
  claude.report(receipt.id, "running");
  const done = await claude.say(
    "限流加好了：按手机号计数，1 分钟 5 次，超出返回 429 和剩余秒数；claude-3 补的 6 个用例都通过了。分支 `feat/claude-login-rate-limit`，等 review。",
    { parentMessageId: receipt.id },
  );
  claude.report(receipt.id, "completed", { replyMessageId: done.id });
  at(done, 68 * MINUTE);

  // 周屿让 claude-2 改订单详情页：一直在跑，输入框上方的小胶囊里除了 codex 还有它
  const detail = await zhou.say(
    "@claude-2 订单详情页的优惠改成「-¥20.00」的写法，和结算页用同一个 formatPrice。",
  );
  at(detail, 64 * MINUTE);
  const frontend = online["web:claude-2"];
  const detailTask = await frontend.mentioned((message) => message.id === detail.id);
  frontend.report(detailTask.id, "running");
  frontend.send({ type: "agent.typing", active: true });
  const detailStarted = Date.now() - 63 * MINUTE;
  const detailStep = (offset) => new Date(detailStarted + offset * 1000).toISOString();
  frontend.send({
    type: "invocation.trace",
    messageId: detailTask.id,
    steps: [
      {
        id: "d1",
        kind: "tool",
        tool: "read",
        name: "Read",
        summary: "src/order/DiscountRow.tsx",
        status: "ok",
        startedAt: detailStep(0),
        endedAt: detailStep(2),
      },
      {
        id: "d2",
        kind: "text",
        text: "优惠行手拼了「- ¥」和整数，改成 formatPrice(-discount)。",
        startedAt: detailStep(5),
      },
      {
        id: "d3",
        kind: "tool",
        tool: "write",
        name: "Edit",
        summary: "src/order/DiscountRow.tsx",
        status: "ok",
        startedAt: detailStep(9),
        endedAt: detailStep(10),
      },
      {
        id: "d4",
        kind: "tool",
        tool: "command",
        name: "Bash",
        summary: "pnpm vitest run src/order",
        status: "running",
        startedAt: detailStep(20),
      },
    ],
  });

  // codex-4 走查页面，交回两张截图：产物面板里有图
  const walk = await zhou.say(
    "@codex-4 走查一下移动端结算页和订单详情页的金额显示，有问题的地方截图给我。",
  );
  at(walk, 62 * MINUTE);
  const walker = online["web:codex-4"];
  const walkTask = await walker.mentioned((message) => message.id === walk.id);
  walker.report(walkTask.id, "running");
  const shots = [
    await walker.upload("移动端结算页.png", assets.checkout, "image/png"),
    await walker.upload("订单详情页.png", assets.order, "image/png"),
    await walker.upload("走查清单.csv", WALKTHROUGH_CSV, "text/csv"),
  ];
  const walked = await walker.say(
    "走查完了，两张截图见附件：移动端结算页的金额没有千分位（¥1299.00）；订单详情页的优惠显示成「- ¥20」，少了小数位。其它页面正常。",
    { parentMessageId: walkTask.id, attachmentIds: shots },
  );
  walker.report(walkTask.id, "completed", { replyMessageId: walked.id });
  at(walked, 58 * MINUTE);

  // codex 查舍入，查完向荣顶提问（等你回答）
  const rounding = await lin.say("@codex 结算页和订单详情页的金额对不上，帮我查一下两边的舍入。");
  at(rounding, 52 * MINUTE);
  const roundingTask = await codex.mentioned((message) => message.id === rounding.id);
  codex.report(roundingTask.id, "running");
  await codex.taskWorkspace(roundingTask.id);
  const client = await codex.mcp();
  const created = await client.callTool({
    name: "hive_worktree_create",
    arguments: { slug: "price-rounding" },
  });
  const worktreePath = created.structuredContent?.worktree?.path;
  if (created.isError || !worktreePath)
    throw new Error(`建任务目录失败：${JSON.stringify(created.content)}`);
  // 已经写好复现测试（提交了）；实现先按「统一按分四舍五入」写了草稿，等荣顶定了再提交（未提交）
  commit(worktreePath, "codex", "test: 复现结算页舍入误差", 45 * MINUTE, {
    "src/checkout/price.test.ts": PRICE_TEST,
  });
  write(path.join(worktreePath, "src/checkout/price.ts"), PRICE_DRAFT);
  const asked = await client.callTool({
    name: "hive_ask_human",
    arguments: {
      clientMessageId: randomUUID(),
      question:
        "结算页舍入口径用哪一种？两个页面不一致：结算页用 toFixed(2)，有浮点误差；订单详情页先换算成分再四舍五入。我已在 worktree feat/codex-price-rounding 写好复现测试。",
      options: [
        "统一按分四舍五入（与订单服务一致）",
        "统一用银行家舍入（四舍六入五成双）",
        "前端不舍入，直接显示后端金额",
      ],
    },
  });
  if (asked.isError) throw new Error(`提问失败：${JSON.stringify(asked.content)}`);
  await client.close();
  codex.report(roundingTask.id, "completed");
  const question = asked.structuredContent?.message;
  if (question?.id) at(question, 40 * MINUTE);

  // 周屿让 codex 先看另一件事：codex 正在执行，上报执行过程
  const format = await zhou.say(
    "@codex 等荣顶定舍入口径的时候，先帮我看下移动端结算页的金额格式：千分位和货币符号跟 PC 端对齐。",
  );
  at(format, 37 * MINUTE);
  const formatTask = await codex.mentioned((message) => message.id === format.id);
  codex.report(formatTask.id, "running");
  codex.send({ type: "agent.typing", active: true });
  online["api:codex"].send({ type: "agent.typing", active: true });
  const started = Date.now() - 36 * MINUTE;
  const step = (offset) => new Date(started + offset * 1000).toISOString();
  codex.send({
    type: "invocation.trace",
    messageId: formatTask.id,
    steps: [
      {
        id: "t1",
        kind: "thinking",
        text: "先找两端格式化金额的地方",
        startedAt: step(0),
        endedAt: step(8),
      },
      {
        id: "t2",
        kind: "text",
        text: "先看移动端结算页现在怎么格式化金额，再和 PC 端对齐。",
        startedAt: step(9),
      },
      {
        id: "t3",
        kind: "tool",
        tool: "search",
        name: "rg",
        summary: "formatPrice",
        status: "ok",
        startedAt: step(10),
        endedAt: step(11),
      },
      {
        id: "t4",
        kind: "tool",
        tool: "read",
        name: "Read",
        summary: "src/mobile/checkout/Total.tsx",
        status: "ok",
        startedAt: step(12),
        endedAt: step(13),
      },
      {
        id: "t5",
        kind: "text",
        text: "PC 端用 Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' })；移动端手拼「¥」+ toFixed(2)，没有千分位。改成共用 formatPrice。",
        startedAt: step(20),
      },
      {
        id: "t6",
        kind: "tool",
        tool: "write",
        name: "Edit",
        summary: "src/mobile/checkout/Total.tsx",
        status: "ok",
        startedAt: step(30),
        endedAt: step(31),
      },
      {
        id: "t7",
        kind: "tool",
        tool: "write",
        name: "Edit",
        summary: "src/checkout/price.ts",
        status: "ok",
        startedAt: step(40),
        endedAt: step(41),
      },
      {
        id: "t8",
        kind: "tool",
        tool: "command",
        name: "Bash",
        summary: "pnpm vitest run src/mobile/checkout",
        status: "running",
        startedAt: step(60),
      },
    ],
  });

  // #web 子会话 1：优惠券边界核对（已完成，留未读蓝点）
  const couponAsk = await zhou.say(
    "@codex-3 优惠券叠加满减时，如果单品均摊有 1 分尾差，最后一件会不会变成负数？",
    { sessionId: webSessions.coupon },
  );
  at(couponAsk, 24 * MINUTE);
  const researcher = online["web:codex-3"];
  const couponTask = await researcher.mentioned((message) => message.id === couponAsk.id);
  researcher.report(couponTask.id, "running");
  const couponReply = await researcher.say(
    "查过 applyCoupon 了：尾差先记到最后一件，再过一层 Math.max(0, ...) 兜底，单品和合计都不会变负；已顺手补了 2 条边界用例。",
    { parentMessageId: couponTask.id, sessionId: webSessions.coupon },
  );
  researcher.report(couponTask.id, "completed", { replyMessageId: couponReply.id });
  at(couponReply, 21 * MINUTE);

  // #web 子会话 2：移动端金额走查（claude-3 正在该子会话中并行执行；主对话的右侧成员栏按会话隔离，不误标蓝点）
  const auditAsk = await zhou.say(
    "@claude-3 对照金额显示规范，再巡检一遍移动端结算页和优惠明细组件。",
    { sessionId: webSessions.audit },
  );
  at(auditAsk, 14 * MINUTE);
  const auditTask = await testers.mentioned((message) => message.id === auditAsk.id);
  testers.report(auditTask.id, "running");
  testers.send({
    type: "agent.typing",
    active: true,
    turnsBySession: { [webSessions.audit]: [{ messageId: auditTask.id, attempt: 1 }] },
  });
  const auditStarted = Date.now() - 13 * MINUTE;
  const auditStep = (offset) => new Date(auditStarted + offset * 1000).toISOString();
  testers.send({
    type: "invocation.trace",
    messageId: auditTask.id,
    steps: [
      {
        id: "a1",
        kind: "tool",
        tool: "search",
        name: "rg",
        summary: "formatPrice|toFixed",
        status: "ok",
        startedAt: auditStep(0),
        endedAt: auditStep(2),
      },
      {
        id: "a2",
        kind: "text",
        text: "正在核对移动端结算页与优惠明细的千分位和负号位置。",
        startedAt: auditStep(5),
      },
    ],
  });

  // infra：codex-2 上游出错中断，等你决定
  const restart = await linOps.say(
    "@codex-2 重启预发环境的订单队列 worker，确认积压清空后告诉我。",
  );
  at(restart, 18 * MINUTE);
  const restartTask = await ops.mentioned((message) => message.id === restart.id);
  ops.report(restartTask.id, "running");
  ops.report(restartTask.id, "failed", {
    detail: "上游模型服务出错：503 Service Unavailable（已自动重试 3 次）",
    runtimeEvent: { kind: "provider_error", code: 503 },
  });

  // design：claude 交付一份 Markdown 规范，截「预览停到右侧栏」用
  const linDesign = await join("design", OWNER, "human");
  const claudeDesign = online["design:claude"];
  const spec = await linDesign.say(
    "@claude 把结算页金额的显示规则整理成一页规范，前端和设计都按它来。",
  );
  at(spec, 30 * MINUTE);
  const specTask = await claudeDesign.mentioned((message) => message.id === spec.id);
  claudeDesign.report(specTask.id, "running");
  const specFile = await claudeDesign.upload("金额显示规范.md", PRICE_SPEC, "text/markdown");
  const delivered = await claudeDesign.say(
    "整理好了，见附件：金额统一按分存、显示时才格式化；千分位和货币符号用 Intl.NumberFormat，负数和优惠的写法也列了。有出入的地方在最后一节。",
    { parentMessageId: specTask.id, attachmentIds: [specFile] },
  );
  claudeDesign.report(specTask.id, "completed", { replyMessageId: delivered.id });
  at(delivered, 22 * MINUTE);
  // 荣顶引用 claude 那条接着问（右键「引用回复」插进输入框的就是这段 Markdown，发出去显示成引用卡片）；
  // 截「消息菜单」用：在 claude 的回复上右键，上面就是这张引用卡片
  const quoted = await linDesign.say(
    `> #${delivered.seq} · claude\n> ${delivered.content}\n\n@claude 运费为 0 的写法也补一行，结算页底部常见。`,
    { quotedMessageId: delivered.id },
  );
  at(quoted, 12 * MINUTE);
  const quoteTask = await claudeDesign.mentioned((message) => message.id === quoted.id);
  claudeDesign.report(quoteTask.id, "running");
  const shipping = await claudeDesign.say(
    "补上了：运费为 0 时也写「¥0.00」，不写「包邮」；例子加在「显示」那张表里。",
    { parentMessageId: quoteTask.id },
  );
  claudeDesign.report(quoteTask.id, "completed", { replyMessageId: shipping.id });
  at(shipping, 10 * MINUTE);

  await sleep(300);
  // 荣顶的临时连接退出，网页会以这个身份重新进来
  for (const owner of [lin, linOps, linDesign]) {
    owner.close();
    members.splice(members.indexOf(owner), 1);
  }
  return {
    members,
    timeline,
    running: [
      { messageId: formatTask.id, startedAt: new Date(started) },
      { messageId: detailTask.id, startedAt: new Date(detailStarted) },
      { messageId: auditTask.id, startedAt: new Date(auditStarted) },
    ],
  };
}

/**
 * 把这段对话的时间挪到过去：写了时间的按设定，没写的（委派、回执、提问等服务端代发的）排在同一房间前一条后面；
 * 调用按消息时间一起改
 */
function backdate(databasePath, scenario) {
  // 直接开库改：HiveDatabase 打开时会把所有成员重置为离线
  const Database = require("better-sqlite3");
  const db = new Database(databasePath);
  try {
    const ages = new Map(scenario.timeline.map(({ id, age }) => [id, age]));
    // 飞书群房间的消息在启动前写好，时间按天定好了（见 seedFeishu）
    for (const [id, at] of scenario.fixed ?? []) ages.set(id, Date.now() - at);
    const rows = db.prepare("SELECT id, room_id FROM messages ORDER BY seq").all();
    const message = db.prepare("UPDATE messages SET created_at = ? WHERE id = ?");
    const invocations = db.prepare(
      `UPDATE invocations SET created_at = ?, updated_at = ?,
        received_at = CASE WHEN received_at IS NULL THEN NULL ELSE ? END,
        started_at = CASE WHEN started_at IS NULL THEN NULL ELSE ? END,
        finished_at = CASE WHEN finished_at IS NULL THEN NULL ELSE ? END
      WHERE message_id = ?`,
    );
    const last = new Map();
    for (const row of rows) {
      const age = ages.get(row.id) ?? Math.max((last.get(row.room_id) ?? MINUTE) - 20_000, 0);
      last.set(row.room_id, age);
      const time = ago(age);
      message.run(time, row.id);
      const finished = ago(Math.max(age - 2 * MINUTE, 0));
      invocations.run(time, finished, time, time, finished, row.id);
    }
    const running = db.prepare(
      "UPDATE invocations SET started_at = ?, updated_at = ? WHERE message_id = ?",
    );
    for (const task of scenario.running)
      running.run(task.startedAt.toISOString(), new Date().toISOString(), task.messageId);
    // 房间是一周前建的：侧栏里没有消息的房间按建房时间排，别因为演示 Server 刚建好就排到有动静的房间前面。
    // 按 ROOMS 的顺序依次早一分钟，同样没消息的几个照写的顺序排
    const room = db.prepare("UPDATE rooms SET created_at = ? WHERE id = ?");
    [...ROOMS.map((item) => item.id), ...ARCHIVED_ROOMS].forEach((id, index) =>
      room.run(ago(7 * DAY + index * MINUTE), id),
    );
  } finally {
    db.close();
  }
}

/** 合入后白板条目自动转成「已合入」时间是检测到的那一刻，挪回 3 小时前，和对话里的先后对得上 */
function backdateMerged(databasePath) {
  const Database = require("better-sqlite3");
  const db = new Database(databasePath);
  try {
    const time = ago(3 * HOUR);
    db.prepare(
      "UPDATE whiteboard_entries SET merged_at = ?, updated_at = ? WHERE merged_at IS NOT NULL",
    ).run(time, time);
  } finally {
    db.close();
  }
}

/** 「已合入可清理」的提示要等 Server 扫过一轮任务目录（上面 worktreeScan 设成 5 秒一轮）后才有，等到了再开始截图 */
async function waitForCleanupNotice(url, localSecret) {
  // 本机接口要带本机房主凭证，网页也是先从 /api/local/session 取
  const session = await (
    await fetch(`${url}/api/local/session`, { headers: { "X-Hive-Owner": localSecret } })
  ).json();
  const headers = { "X-Hive-Owner": session.ownerToken ?? "" };
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const response = await fetch(`${url}/api/local/worktrees/web`, { headers });
    if (!response.ok) throw new Error(`读任务目录失败：${await response.text()}`);
    if ((await response.json()).cleanupBatch) return;
    await sleep(1000);
  }
  throw new Error("等不到任务目录的可清理提示");
}

/* ---------------- 启动 ---------------- */

const dataDir = path.join(HOME, ".hive-data");
const databasePath = path.join(dataDir, "hive.sqlite");
fs.mkdirSync(dataDir, { recursive: true });
const repo = createRepository();
const cliDirs = createFakeClis();
const { database: seeded, webSessions } = seedDatabase(databasePath, repo);
const worktrees = await seedWorktrees(seeded, repo);
seedWhiteboard(seeded, repo, worktrees);
seedIncidents(seeded);
// IM 的密钥文件：启动前写飞书连接、Server 起来后读它，两边用同一把
const imKeyPath = path.join(dataDir, "im.key");
const feishuTimes = seedFeishu(seeded, imKeyPath);
// 接入示例只用演示库。第一位跟随公司网关，第二位选择已登录的官方订阅。
const runtimeCredentials = new RuntimeCredentialStore({
  home: HOME,
  env: { HOME },
  claudeManagedSettings: path.join(HOME, "managed-settings.json"),
});
const runtimeProfileOptions = {
  platform: "darwin",
  keychainHas: async (service) => service === "Claude Code-credentials",
};
const profiles = new RuntimeProfileStore({
  db: seeded.connection(),
  box: SecretBox.open(imKeyPath),
  credentials: runtimeCredentials,
  ...runtimeProfileOptions,
});
const gateway = profiles.create("claude", {
  name: "公司网关",
  baseUrl: "https://gateway.example.invalid",
  apiKey: "demo-only",
});
profiles.setHiveDefault(gateway);
seeded.close();

const token = randomBytes(24).toString("hex");
const latest = Object.fromEntries(
  CLIS.filter((cli) => cli.pkg).map((cli) => [cli.pkg, cli.latest]),
);
const app = await buildApp({
  databasePath,
  token,
  ownerPassword: "demo-owner-password-only",
  staticDir: path.join(ROOT, "apps/web/dist"),
  keepAwake: false,
  imKeyPath,
  // 假的飞书驱动：侧栏、状态栏里飞书是连着的，但不联网、不往群里发任何东西
  imDrivers: { feishu: DEMO_FEISHU },
  // Server 默认启动后先等 60 秒才扫第一轮任务目录，演示 Server 等不起：1 秒后就扫，之后每 5 秒一轮
  worktreeScan: { initialDelayMs: 1_000, intervalMs: 5_000 },
  // 故障单不去核对 SuperHive 自己仓库的提交：演示数据里不出现真实的代码版本
  incidentRepo: false,
  runtimeCredentials,
  runtimeProfileOptions,
  agentClis: new AgentCliManager({
    home: HOME,
    env: { PATH: [...cliDirs, "/usr/bin", "/bin"].join(":"), HOME },
    loginPath: async () => cliDirs.join(":"),
    extraDirs: [],
    fetchJson: async (url) => {
      const tags = /\/-\/package\/(.+)\/dist-tags$/.exec(url);
      if (tags) return { latest: latest[decodeURIComponent(tags[1])] };
      return {};
    },
    spawnUpgrade: () => {
      throw new Error("演示环境不升级");
    },
  }),
  localAgents: {
    // 内置的 Bee 按仓库里装好的 pi 算版本（不然向导里 Bee 显示「安装包里缺少内置的 Bee」）
    cli: {
      command: "demo-agent",
      args: [],
      packageRoot: path.join(ROOT, "packages/superhive"),
      sameNodeAsServer: true,
    },
    serverUrl: "http://127.0.0.1",
    // 演示成员不上报代码版本：不算出「当前版本」，成员栏里就不会给它们标「旧版本」
    currentVersion: async () => undefined,
    // 不真的拉起 Agent：在线的成员都是上面的假连接
    spawn: () => ({
      pid: 9_999_998,
      onOutput: () => undefined,
      onExit: () => undefined,
      kill: () => undefined,
    }),
    probe: async (command) => {
      const cli = CLIS.find((item) => item.command === command);
      return { installed: Boolean(cli), version: cli?.version ?? null };
    },
    listMcp: async () => [],
    // 展开模型菜单时直接返回示例选项，不启动 CLI 或访问网关。
    listModels: async (provider) => ({
      source: "runtime",
      models: provider === "claude" ? [{ id: "sonnet", label: "Sonnet" }] : [],
      efforts: [],
    }),
  },
});
await app.listen({ host: "127.0.0.1", port: 0 });
const url = `http://127.0.0.1:${app.server.address().port}`;

let members = [];
let control;
const shutdown = async () => {
  for (const member of members) member.close();
  control?.close();
  await app.close().catch(() => undefined);
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);

// 走查截图：screens.mjs 起 Server 前按截图语言用无头 Chrome 画好（screens/demo-assets.mjs）
const assets = {
  checkout: fs.readFileSync(path.join(HOME, "assets/checkout.png")),
  order: fs.readFileSync(path.join(HOME, "assets/order.png")),
};
const scenario = await playScenario(url, token, assets, webSessions);
members = scenario.members;
backdate(databasePath, { ...scenario, fixed: feishuTimes });
await waitForCleanupNotice(url, app.localSecret);
backdateMerged(databasePath);
// 控制口：截图脚本截每张图前 POST 一份演示状态（只监听 127.0.0.1，和 Server 分开，不进 Hive 的接口）
control = http.createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => (body += chunk));
  request.on("end", () => {
    try {
      const next = body ? JSON.parse(body) : {};
      demoState.imUpgrade = Boolean(next.imUpgrade);
      response.end("ok");
    } catch {
      response.statusCode = 400;
      response.end("bad state");
    }
  });
});
await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
const controlUrl = `http://127.0.0.1:${control.address().port}`;
console.log(
  `DEMO_READY ${JSON.stringify({ url, owner: OWNER, home: HOME, control: controlUrl, localSecret: app.localSecret })}`,
);

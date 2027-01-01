// 3D 房间展示截图用的演示 Server：独立临时目录与数据库，10 位多运行时 Agent 在 3D 工作室中
// 协同讨论（两张圆桌 + 四座独立工位，含实时发言字幕、待回答提问与悬浮房间对话），
// 供 docs:screens 生成 studio-3d / studio-3d-mobile 中英文昼夜四套真实界面截图。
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
  throw new Error("demo-3d-server 要由 screens.mjs 拉起：HOME 必须是临时演示目录");

const { buildApp } = await import(path.join(SERVER, "src/app.ts"));
const { HiveDatabase } = await import(path.join(SERVER, "src/database.ts"));
const { AgentCliManager } = await import(path.join(SERVER, "src/agent-clis.ts"));
const { RuntimeCredentialStore } = await import(path.join(SERVER, "src/runtime-credentials.ts"));
const { SecretBox } = await import(path.join(SERVER, "src/im/secret-box.ts"));
const require = createRequire(path.join(SERVER, "package.json"));
const { Client } = await import(require.resolve("@modelcontextprotocol/sdk/client/index.js"));
const { StreamableHTTPClientTransport } = await import(
  require.resolve("@modelcontextprotocol/sdk/client/streamableHttp.js")
);

const MINUTE = 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ago = (ms) => new Date(Date.now() - ms).toISOString();

export const OWNER = "荣顶";

const AGENTS = {
  claude: { provider: "claude", persona: "架构设计与代码 review" },
  gemini: { provider: "gemini", persona: "前端视觉与交互方案" },
  codex: { provider: "codex", persona: "核心实现与自动化测试" },
  bee: { provider: "bee", persona: "需求梳理与文档编写" },
  grok: { provider: "grok", persona: "发布检查与性能验证" },
  agy: { provider: "agy", persona: "多端适配与无障碍检查" },
  copilot: { provider: "copilot", persona: "接口联调与脚本工具" },
  kimi: { provider: "kimi", persona: "文案润色与多语言校对" },
  qoder: { provider: "qoder", persona: "组件重构与样式对齐" },
  deepseek: { provider: "dsh", persona: "数据查询与边界分析" },
};

function createRepository() {
  const repo = path.join(HOME, "work/studio");
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "codex",
        GIT_AUTHOR_EMAIL: "codex@example.invalid",
        GIT_COMMITTER_NAME: "codex",
        GIT_COMMITTER_EMAIL: "codex@example.invalid",
      },
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "# studio\n\nDemo repository.\n");
  git("add", ".");
  git("commit", "-q", "-m", "chore: init studio");
  return repo;
}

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
            features: ["room-sessions"],
          }
        : {}),
    });
    await this.next((event) => event.type === "room.snapshot");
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

  async say(content, extra = {}) {
    const clientMessageId = randomUUID();
    this.send({ type: "message.send", clientMessageId, content, ...extra });
    const created = await this.next(
      (event) =>
        event.type === "message.created" && event.message.clientMessageId === clientMessageId,
    );
    return created.message;
  }

  async mentioned(match) {
    const event = await this.next((item) => item.type === "agent.mentioned" && match(item.message));
    return event.message;
  }

  report(messageId, status, extra = {}) {
    this.send({ type: "invocation.report", messageId, status, ...extra });
  }

  agentHeaders() {
    return {
      Authorization: `Bearer ${this.token}`,
      "X-Hive-Room": this.room,
      "X-Hive-Agent-Name": this.name,
    };
  }

  async mcp() {
    const transport = new StreamableHTTPClientTransport(new URL(`${this.url}/mcp`), {
      requestInit: { headers: this.agentHeaders() },
    });
    const client = new Client({ name: "hive-docs-3d-demo", version: "0.1.0" });
    await client.connect(transport);
    return client;
  }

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

async function playScenario(url, token) {
  const members = [];
  const join = async (name, type) => {
    const member = await new Member(url, token, "studio", name, type, AGENTS[name]).connect();
    members.push(member);
    return member;
  };
  const timeline = [];
  const at = (message, age) => timeline.push({ id: message.id, age });

  const owner = await join(OWNER, "human");
  const zhou = await join("周屿", "human");
  const agents = {};
  for (const name of Object.keys(AGENTS)) agents[name] = await join(name, "agent");

  // 独立工位 1–4：先派发，让 4 位 Agent 在各自工位稳定执行
  const soloJobs = [
    ["copilot", "@copilot 核对一下文档站所有站内锚点和构建检查脚本。", 18 * MINUTE],
    ["kimi", "@kimi 润色中英文对照指南里的术语和按键说明。", 16 * MINUTE],
    ["qoder", "@qoder 检查昼夜切换卡片在浅色主题下的对比度。", 14 * MINUTE],
    ["deepseek", "@deepseek 排查一下离线额度统计和连接器边界说明。", 12 * MINUTE],
  ];
  const soloTasks = {};
  for (const [name, prompt, age] of soloJobs) {
    const msg = await owner.say(prompt);
    at(msg, age);
    const task = await agents[name].mentioned((m) => m.id === msg.id);
    soloTasks[name] = task;
    agents[name].report(task.id, "running");
    agents[name].send({ type: "agent.typing", active: true });
  }

  // 圆桌 1（3 人协同讨论）：claude、gemini、codex 同一条派发链
  const t1Ask = await owner.say(
    "@claude @gemini @codex 这版官网和 3D 工作室上线前，一起对一下首屏动效和昼夜配色。",
  );
  at(t1Ask, 9 * MINUTE);
  const t1Tasks = await Promise.all(
    ["claude", "gemini", "codex"].map((name) => agents[name].mentioned((m) => m.id === t1Ask.id)),
  );
  for (const [idx, name] of ["claude", "gemini", "codex"].entries()) {
    agents[name].report(t1Tasks[idx].id, "running");
  }
  await sleep(150);
  const t1Codex = await agents.codex.tool("hive_message_send", {
    content: "首屏和昼夜资源的自动化校验全部通过，浅深主题切换零闪烁。",
    parentMessageId: t1Ask.id,
    progress: true,
  });
  if (t1Codex.message?.id) at(t1Codex.message, 7 * MINUTE);
  const t1Claude = await agents.claude.tool("hive_message_send", {
    content: "建议把 3D 房间昼夜切换放到首屏下面第一屏，视觉过渡最自然。",
    parentMessageId: t1Ask.id,
    progress: true,
  });
  if (t1Claude.message?.id) at(t1Claude.message, 5 * MINUTE);
  for (const name of ["claude", "gemini", "codex"])
    agents[name].send({ type: "agent.typing", active: true });

  // 圆桌 2（3 人协同讨论）：bee、grok、agy 同一条派发链
  const t2Ask = await zhou.say(
    "@bee @grok @agy 同步复核一下移动端窄屏布局、语音输入引导和发布说明。",
  );
  at(t2Ask, 4 * MINUTE);
  const t2Tasks = await Promise.all(
    ["bee", "grok", "agy"].map((name) => agents[name].mentioned((m) => m.id === t2Ask.id)),
  );
  for (const [idx, name] of ["bee", "grok", "agy"].entries()) {
    agents[name].report(t2Tasks[idx].id, "running");
  }
  await sleep(150);
  const t2Grok = await agents.grok.tool("hive_message_send", {
    content: "390px 与 320px 窄屏均无横向溢出，准备输出最终预览图。",
    parentMessageId: t2Ask.id,
    progress: true,
  });
  if (t2Grok.message?.id) at(t2Grok.message, 2 * MINUTE);
  for (const name of ["bee", "grok", "agy"])
    agents[name].send({ type: "agent.typing", active: true });

  // 给 copilot 再上报一段实时步骤，方便在需要时展示执行轨迹
  const traceStarted = Date.now() - 5 * MINUTE;
  const stepAt = (sec) => new Date(traceStarted + sec * 1000).toISOString();
  agents.copilot.send({
    type: "invocation.trace",
    messageId: soloTasks.copilot.id,
    steps: [
      {
        id: "s1",
        kind: "tool",
        tool: "command",
        name: "Bash",
        summary: "pnpm --filter @superhive/docs verify",
        status: "running",
        startedAt: stepAt(0),
      },
    ],
  });

  // 上报服务商演示额度（让底栏显示干净的剩余额度指标）
  const nowIso = new Date().toISOString();
  const resetIso = new Date(Date.now() + 4 * 60 * MINUTE).toISOString();
  const weekIso = new Date(Date.now() + 4 * 24 * 60 * MINUTE).toISOString();
  agents.claude.send({
    type: "agent.quota",
    quota: [
      { kind: "primary", minutes: 300, remaining: 78, resetsAt: resetIso, at: nowIso },
      { kind: "secondary", minutes: 10080, remaining: 64, resetsAt: weekIso, at: nowIso },
    ],
  });
  agents.codex.send({
    type: "agent.quota",
    quota: [
      { kind: "primary", minutes: 300, remaining: 86, resetsAt: resetIso, at: nowIso },
      { kind: "secondary", minutes: 10080, remaining: 72, resetsAt: weekIso, at: nowIso },
    ],
  });

  await sleep(300);
  owner.close();
  members.splice(members.indexOf(owner), 1);
  return { members, timeline };
}

function backdate(databasePath, scenario) {
  const Database = require("better-sqlite3");
  const db = new Database(databasePath);
  try {
    const updateMsg = db.prepare("UPDATE messages SET created_at = ? WHERE id = ?");
    for (const { id, age } of scenario.timeline) updateMsg.run(ago(age), id);
  } finally {
    db.close();
  }
}

const dataDir = path.join(HOME, ".hive-data");
const databasePath = path.join(dataDir, "hive.sqlite");
fs.mkdirSync(dataDir, { recursive: true });
const repo = createRepository();
const seeded = new HiveDatabase(databasePath);
seeded.createRoom({ id: "studio", name: "studio", createdBy: OWNER });
seeded.updateRoom("studio", { workspace: repo, leadAgent: "claude" });
for (const [name, agent] of Object.entries(AGENTS)) {
  seeded.createLocalAgent({
    name,
    provider: agent.provider,
    access: "workspace",
    cwd: repo,
    model: null,
  });
}
seeded.setSetting("whats-new", require("../../packages/superhive/package.json").version);
seeded.close();

const imKeyPath = path.join(dataDir, "im.key");
SecretBox.open(imKeyPath);
const runtimeCredentials = new RuntimeCredentialStore({
  home: HOME,
  env: { HOME },
  claudeManagedSettings: path.join(HOME, "managed-settings.json"),
});

const token = randomBytes(24).toString("hex");
const app = await buildApp({
  databasePath,
  token,
  ownerPassword: "demo-owner-password-only",
  staticDir: path.join(ROOT, "apps/web/dist"),
  keepAwake: false,
  imKeyPath,
  incidentRepo: false,
  runtimeCredentials,
  agentClis: new AgentCliManager({
    home: HOME,
    env: { PATH: "/usr/bin:/bin", HOME },
    loginPath: async () => "",
    extraDirs: [],
    fetchJson: async () => ({}),
    spawnUpgrade: () => {
      throw new Error("演示环境不升级");
    },
  }),
  localAgents: {
    cli: {
      command: "demo-agent",
      args: [],
      packageRoot: path.join(ROOT, "packages/superhive"),
      sameNodeAsServer: true,
    },
    serverUrl: "http://127.0.0.1",
    currentVersion: async () => undefined,
    spawn: () => ({
      pid: 9_999_997,
      onOutput: () => undefined,
      onExit: () => undefined,
      kill: () => undefined,
    }),
    probe: async () => ({ installed: false, version: null }),
    listMcp: async () => [],
    listModels: async () => ({ source: "runtime", models: [], efforts: [] }),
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

const scenario = await playScenario(url, token);
members = scenario.members;
backdate(databasePath, scenario);

control = http.createServer((_request, response) => {
  response.end("ok");
});
await new Promise((resolve) => control.listen(0, "127.0.0.1", resolve));
const controlUrl = `http://127.0.0.1:${control.address().port}`;

console.log(
  `DEMO_READY ${JSON.stringify({ url, owner: OWNER, home: HOME, control: controlUrl, localSecret: app.localSecret })}`,
);

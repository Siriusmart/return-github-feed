// 首屏可交互演示（hero-demo.ts）的中英文案。只在大屏上按需加载，不进页面 HTML。人名、房间、文件都是演示数据。
import type { agentLogos } from "./runtime-logos";

export interface DemoMember {
  id: string;
  name: string;
  kind: "human" | "agent";
  role: string;
  /** 人的头像底色；Agent 的头像画运行时标识，不用底色 */
  color?: string;
  /** Agent 的运行时，头像里画它的标识（runtime-logos.ts） */
  runtime?: keyof typeof agentLogos;
  lead?: boolean;
  local?: boolean;
}

/**
 * 每个房间里的 Hive 成员（memberList 的 id），成员栏按这个列，在线人数也按它数，侧栏、顶栏、成员页签三处一致。
 * 演示里 Hive 成员都在线；飞书房间里群同步来的人是访客、不在线，从群消息里取，不写在这里。中英共用。
 */
const roomMembers = {
  api: [
    "rong",
    "codex",
    "zhou",
    "claude",
    "claude-2",
    "codex-2",
    "claude-3",
    "codex-3",
    "zhou-codex",
  ],
  web: [
    "rong",
    "codex",
    "zhou",
    "claude",
    "claude-2",
    "gemini",
    "codex-2",
    "claude-3",
    "grok",
    "codex-3",
    "zhou-codex",
  ],
  infra: ["rong", "codex-3"],
  release: ["rong"],
  "fs-checkout": ["rong", "claude", "claude-3", "codex-2", "gemini", "grok"],
  "fs-support": ["rong", "codex", "claude-2", "claude-3", "grok", "gemini"],
  "fs-daily": ["rong", "gemini", "claude", "claude-2", "codex-2", "grok"],
  "fs-oncall": ["rong", "zhou", "grok", "claude", "claude-3", "codex-3", "gemini"],
};

/** 飞书群房间里的一条消息：who 是群里的人（不是 Hive 成员，头像底色见 feishu.colors） */
export interface DemoGroupMessage {
  who: string;
  text: string;
  time: string;
}

/** 绑了飞书群的房间：群里的闲聊折成一行，有人 @ Agent 派活，Agent 回复 */
export interface DemoGroupRoom {
  id: string;
  name: string;
  /** 房间里的 Hive 成员，见 roomMembers；群里的人另算访客 */
  members: string[];
  /** 有未读：房间名右边一个蓝点，点开房间就清掉 */
  unread?: boolean;
  /** 群里别的机器人发的一条：只同步进房间、不派活 */
  bot?: DemoGroupMessage;
  /** 没 @ 机器人的群闲聊，默认折成一行「群聊 N 条」 */
  chatter: DemoGroupMessage[];
  ask: DemoGroupMessage;
  /** 被 @ 的 Agent（memberList 里的 id）和它的回复 */
  agent: string;
  reply: string;
  replyTime: string;
}

export interface DemoText {
  label: string;
  newRoom: string;
  search: string;
  mentions: string;
  tasks: string;
  incidents: string;
  schedules: string;
  connectors: string;
  roomsTitle: string;
  rooms: { id: string; name: string; members: string[] }[];
  /** 「5 在线」：侧栏房间名右边、顶栏房间名后面 */
  online: (count: number) => string;
  /** 成员栏里在线成员下面那组的标题：「离线 · 3」 */
  offline: (count: number) => string;
  feishu: {
    title: string;
    rooms: DemoGroupRoom[];
    /** 「飞书，4 个房间」：分组标题给读屏的说法；折起来藏了有未读的房间时带上几间 */
    label: (count: number, unread: number) => string;
    unread: string;
    /** @ 了机器人、派给 Agent 的消息 */
    via: string;
    /** 没 @ 机器人、只同步进房间的群消息 */
    viaGroup: string;
    bot: string;
    fold: (count: number) => string;
    /** 折叠行里的人：最多列两个名字，多了写「等 N 人」 */
    people: (names: string[], total: number) => string;
    expand: string;
    collapse: string;
    /** 群里同步来的人在成员栏里的说明 */
    guest: string;
    /** 群里的人的头像底色 */
    colors: Record<string, string>;
  };
  me: string;
  meNote: string;
  terminal: string;
  members: string;
  currentTasks: string;
  onlineMembers: string;
  otherMembers: string;
  progress: string;
  local: string;
  lead: string;
  human: string;
  memberList: DemoMember[];
  board: { slot: string; items: { key: string; text: string; who: string }[] }[];
  boardDone: { key: string; text: string; who: string };
  composer: string;
  send: string;
  noMatch: string;
  status: {
    waiting: string;
    running: string;
    done: string;
    stopping: string;
    stopped: string;
    stop: string;
    details: string;
  };
  agentTag: string;
  api: {
    ask: string;
    loginTask: string;
    ciTask: string;
    question: string;
    options: string[];
    single: string;
    waiting: string;
    answered: string;
    zhou: string;
    claude2Steps: string[];
    claude2Reply: string;
    codexSteps: string[];
    codexReply: string;
    stoppedNote: string;
  };
  web: {
    ask: string;
    reply: string;
    file: string;
    fileMeta: string;
    previewTitle: string;
    previewBody: string;
    /** 「源码」那一页显示的 Markdown 原文，也是「下载」下到的内容 */
    source: string;
    size: string;
    view: string;
    raw: string;
    download: string;
    dock: string;
    undock: string;
    maximize: string;
    restore: string;
    close: string;
  };
  chat: { steps: string[]; reply: (agent: string) => string };
  term: {
    hint: string;
    unknown: (command: string) => string;
    ls: string;
    git: string;
    test: string[];
  };
  head: {
    rooms: string;
    side: string;
    studio3d: string;
    chatView: string;
    topic: string;
    artifacts: string;
    code: string;
    share: string;
    cancel: string;
  };
  studio3d: {
    day: string;
    night: string;
    altDay: string;
    altNight: string;
    caption: string;
  };
  topic: { title: string; note: string };
  artifacts: {
    title: string;
    search: string;
    kinds: string;
    all: string;
    images: string;
    files: string;
    back: string;
    items: {
      name: string;
      kind: "image" | "file";
      meta: string;
      who: string;
      art?: "before" | "after";
    }[];
    imageNote: string;
    /** 产物里那两张「截图」上的数字 */
    badge: { before: string; after: string };
  };
  code: {
    title: string;
    branch: string;
    tabs: string[];
    against: string;
    summary: string;
    changes: {
      path: string;
      dir: string;
      flag: "A" | "M";
      add: number;
      del: number;
      diff: string[];
    }[];
    tree: { path: string; depth: number; dir?: boolean; body?: string }[];
    commits: { hash: string; text: string; who: string; when: string }[];
    pick: string;
  };
  share: {
    selected: (count: number) => string;
    all: string;
    copy: string;
    download: string;
    image: string;
    exit: string;
    copied: string;
    downloaded: string;
    imageNote: string;
    empty: string;
  };
  tips: Record<string, string>;
  now: string;
  elapsed: (seconds: number) => string;
}

const zhMembers: DemoMember[] = [
  { id: "rong", name: "荣顶", kind: "human", role: "Human", color: "#7c3aed" },
  {
    id: "codex",
    name: "codex",
    kind: "agent",
    role: "Codex · 写代码、修 bug、补测试",
    runtime: "codex",
    local: true,
  },
  { id: "zhou", name: "周屿", kind: "human", role: "Human", color: "#10b981" },
  {
    id: "claude",
    name: "claude",
    kind: "agent",
    role: "Claude Code · 架构设计与代码 review",
    runtime: "claude",
    lead: true,
    local: true,
  },
  {
    id: "claude-2",
    name: "claude-2",
    kind: "agent",
    role: "Claude Code · 测试与 CI",
    runtime: "claude",
    local: true,
  },
  {
    id: "gemini",
    name: "gemini",
    kind: "agent",
    role: "Gemini CLI · 数据分析与报表",
    runtime: "gemini",
    local: true,
  },
  {
    id: "codex-2",
    name: "codex-2",
    kind: "agent",
    role: "Codex · 查资料与方案对比",
    runtime: "codex",
    local: true,
  },
  {
    id: "claude-3",
    name: "claude-3",
    kind: "agent",
    role: "Claude Code · 文档与小改动",
    runtime: "claude",
    local: true,
  },
  {
    id: "grok",
    name: "grok",
    kind: "agent",
    role: "Grok Build · 告警分诊与发版",
    runtime: "grok",
    local: true,
  },
  {
    id: "codex-3",
    name: "codex-3",
    kind: "agent",
    role: "Codex · 运维脚本与环境巡检",
    runtime: "codex",
    local: true,
  },
  {
    id: "zhou-codex",
    name: "zhou-codex",
    kind: "agent",
    role: "Codex · 周屿的电脑 · 网关与联调",
    runtime: "codex",
  },
];

const enMembers: DemoMember[] = [
  { id: "rong", name: "Rong", kind: "human", role: "Human", color: "#7c3aed" },
  {
    id: "codex",
    name: "codex",
    kind: "agent",
    role: "Codex · code, bug fixes, tests",
    runtime: "codex",
    local: true,
  },
  { id: "zhou", name: "Zhou", kind: "human", role: "Human", color: "#10b981" },
  {
    id: "claude",
    name: "claude",
    kind: "agent",
    role: "Claude Code · design and code review",
    runtime: "claude",
    lead: true,
    local: true,
  },
  {
    id: "claude-2",
    name: "claude-2",
    kind: "agent",
    role: "Claude Code · tests and CI",
    runtime: "claude",
    local: true,
  },
  {
    id: "gemini",
    name: "gemini",
    kind: "agent",
    role: "Gemini CLI · data and reports",
    runtime: "gemini",
    local: true,
  },
  {
    id: "codex-2",
    name: "codex-2",
    kind: "agent",
    role: "Codex · research and options",
    runtime: "codex",
    local: true,
  },
  {
    id: "claude-3",
    name: "claude-3",
    kind: "agent",
    role: "Claude Code · docs and small fixes",
    runtime: "claude",
    local: true,
  },
  {
    id: "grok",
    name: "grok",
    kind: "agent",
    role: "Grok Build · alerts and releases",
    runtime: "grok",
    local: true,
  },
  {
    id: "codex-3",
    name: "codex-3",
    kind: "agent",
    role: "Codex · ops scripts and checks",
    runtime: "codex",
    local: true,
  },
  {
    id: "zhou-codex",
    name: "zhou-codex",
    kind: "agent",
    role: "Codex · Zhou's machine · gateway work",
    runtime: "codex",
  },
];

const testOutput = [
  "",
  " RUN  v3.2.4 ~/work/api",
  "",
  " ✓ src/auth/refresh.test.ts (8 tests) 64ms",
  " ✓ src/auth/session.test.ts (5 tests) 22ms",
  " ✓ src/routes/login.test.ts (6 tests) 41ms",
  "",
  " Test Files  3 passed (3)",
  "      Tests  19 passed (19)",
];

export const demoText: Record<"zh-CN" | "en", DemoText> = {
  "zh-CN": {
    label: "SuperHive 可交互演示（演示数据）",
    newRoom: "新建",
    search: "搜索消息",
    mentions: "提及我",
    tasks: "Agent 任务",
    incidents: "故障",
    schedules: "定时",
    connectors: "连接器",
    roomsTitle: "房间列表",
    rooms: [
      { id: "api", name: "api", members: roomMembers.api },
      { id: "web", name: "web", members: roomMembers.web },
      { id: "infra", name: "infra", members: roomMembers.infra },
      { id: "release", name: "release", members: roomMembers.release },
    ],
    online: (count) => `${count} 在线`,
    offline: (count) => `离线 · ${count}`,
    feishu: {
      title: "飞书",
      rooms: [
        {
          id: "fs-checkout",
          name: "结算改版群",
          members: roomMembers["fs-checkout"],
          chatter: [
            { who: "林晓", text: "优惠券那一栏的新稿放群公告了", time: "13:31" },
            { who: "赵一", text: "收到，下午对一下", time: "13:36" },
          ],
          ask: {
            who: "王磊",
            text: "@claude 结算接口 v2 的 discount 是按分还是按元？",
            time: "13:40",
          },
          agent: "claude",
          reply: "按分。前端只在显示时格式化，写法已补进金额规范。",
          replyTime: "13:42",
        },
        {
          id: "fs-support",
          name: "客服反馈群",
          members: roomMembers["fs-support"],
          unread: true,
          chatter: [
            { who: "孙悦", text: "今天退款相关的工单又多了 12 单", time: "14:02" },
            { who: "吴敏", text: "大多是 iOS 15 的用户", time: "14:09" },
            { who: "何川", text: "我这边也收到两单", time: "14:15" },
          ],
          ask: { who: "孙悦", text: "@codex 有用户反馈退款页白屏，能帮忙看下吗？", time: "14:20" },
          agent: "codex",
          reply: "复现了：iOS 15 不支持 structuredClone，已换写法，提交 a17c3d0。",
          replyTime: "14:31",
        },
        {
          id: "fs-daily",
          name: "运营日报群",
          members: roomMembers["fs-daily"],
          unread: true,
          bot: {
            who: "日报助手",
            text: "【运营日报】昨日新增 1,284 人，次日留存 41%。",
            time: "09:00",
          },
          chatter: [
            { who: "许诺", text: "留存又掉了一点", time: "09:05" },
            { who: "赵一", text: "可能是投放那边", time: "09:08" },
          ],
          ask: { who: "许诺", text: "@gemini 把留存按渠道拆一下", time: "09:12" },
          agent: "gemini",
          reply: "拆好了：自然流量 46%，投放 33%，老带新 52%。",
          replyTime: "09:16",
        },
        {
          id: "fs-oncall",
          name: "发版值班群",
          members: roomMembers["fs-oncall"],
          chatter: [
            { who: "赵一", text: "今晚发版窗口定在 8 点", time: "14:40" },
            { who: "王磊", text: "告警我来盯", time: "14:44" },
          ],
          ask: { who: "赵一", text: "@grok 8 点发版，先跑一遍冒烟测试", time: "14:52" },
          agent: "grok",
          reply: "冒烟 42 项全过，可以发。",
          replyTime: "14:58",
        },
      ],
      label: (count, unread) =>
        `飞书，${count} 个房间${unread ? `，${unread} 个房间有未读消息` : ""}`,
      unread: "有未读消息",
      via: "来自飞书",
      viaGroup: "来自飞书群",
      bot: "机器人",
      fold: (count) => `群聊 ${count} 条`,
      people: (names, total) =>
        total > names.length ? `${names.join("、")}等 ${total} 人` : names.join("、"),
      expand: "展开",
      collapse: "收起",
      guest: "访客",
      colors: {
        林晓: "#22a06b",
        赵一: "#a855f7",
        王磊: "#dc4c4c",
        孙悦: "#0d9488",
        吴敏: "#d97706",
        何川: "#3b82f6",
        许诺: "#db2777",
        日报助手: "#6366f1",
      },
    },
    me: "荣顶",
    meNote: "当前身份",
    terminal: "终端",
    members: "成员",
    currentTasks: "当前任务",
    onlineMembers: "在线成员",
    otherMembers: "其他在线成员",
    progress: "进展",
    local: "本机",
    lead: "主",
    human: "人类",
    memberList: zhMembers,
    board: [
      {
        slot: "进行中",
        items: [
          {
            key: "token-refresh-race",
            text: "登录偶发 401：并发刷新 token 互相作废，在查。",
            who: "codex",
          },
          { key: "e2e-flaky", text: "CI 上 e2e 偶发超时，查端口冲突。", who: "claude-2" },
        ],
      },
      {
        slot: "已就绪",
        items: [
          { key: "error-codes", text: "《API 错误码规范》已交付，前后端按它来。", who: "claude" },
        ],
      },
    ],
    boardDone: {
      key: "token-refresh-race",
      text: "同一用户的并发刷新合并成一次，已提交 3f9c2e1，测试 19/19 通过。",
      who: "codex",
    },
    composer: "发送消息，输入 @ 选择成员…",
    send: "发送",
    noMatch: "没有匹配的成员",
    status: {
      waiting: "等你回答",
      running: "进行中",
      done: "已完成",
      stopping: "停止中…",
      stopped: "已停止",
      stop: "停止",
      details: "详情",
    },
    agentTag: "Agent",
    api: {
      loginTask: "登录偶发 401",
      ciTask: "排查 CI 超时",
      ask: "@codex 登录接口偶发 401，帮我查一下 token 刷新是不是有并发问题。",
      question:
        "@荣顶 查到了：两个请求同时发现 token 过期，会各刷新一次，后一次把前一次签发的 refresh token 作废，前一个请求就 401。修法选哪种？",
      options: [
        "同一用户的刷新合并成一次（singleflight）",
        "旧 refresh token 保留 30 秒宽限期",
        "服务端不动，让客户端串行刷新",
      ],
      single: "单选",
      waiting: "等你回答",
      answered: "已回答",
      zhou: "@claude-2 CI 上 e2e 偶发超时，帮我看看是不是端口冲突。",
      claude2Steps: [
        "读取 .github/workflows/ci.yml",
        "运行 pnpm test:e2e --repeat 20",
        "20 次里 3 次 EADDRINUSE :4000",
        "编辑 tests/e2e/setup.ts · 每个 worker 用随机端口",
        "运行 pnpm test:e2e --repeat 20",
        "20/20 通过",
      ],
      claude2Reply:
        "原因是几个 e2e worker 抢同一个 4000 端口。改成每个 worker 用随机端口，连跑 20 次全过。",
      codexSteps: [
        "读取 src/auth/refresh.ts",
        "编辑 src/auth/refresh.ts · 同一用户的刷新合并成一次",
        "新增 src/auth/refresh.test.ts · 并发 50 个请求",
        "运行 pnpm vitest run src/auth",
        "提交 3f9c2e1 fix(auth): 并发刷新 token 合并成一次",
      ],
      codexReply:
        "改好了：同一用户的并发刷新合并成一次，50 个并发请求不再 401。提交 3f9c2e1，测试 19/19 通过，已登记到白板。",
      stoppedNote: "这一轮已停止，已经做过的改动不会回滚。",
    },
    web: {
      ask: "@claude 把 API 的错误码整理成一页规范，前后端都按它来。",
      reply:
        "整理好了，见附件：错误统一返回 { code, message }，code 用大写常量；列了常用的几类和对应的 HTTP 状态，前端按 code 判断，不按文案。",
      file: "API 错误码规范.md",
      fileMeta: "1.2 KB · 点击预览",
      previewTitle: "API 错误码规范",
      previewBody:
        "<h4>返回格式</h4><ul><li>出错时统一返回 <code>{ code, message }</code>，<code>code</code> 是大写常量。</li><li>前端按 <code>code</code> 判断，<code>message</code> 只给人看。</li></ul><h4>常用错误码</h4><table><tr><th>code</th><th>HTTP</th><th>场景</th></tr><tr><td>AUTH_EXPIRED</td><td>401</td><td>token 过期，先刷新再重试</td></tr><tr><td>FORBIDDEN</td><td>403</td><td>没有权限</td></tr><tr><td>VALIDATION_FAILED</td><td>422</td><td>参数不合法</td></tr><tr><td>RATE_LIMITED</td><td>429</td><td>限流，按 Retry-After 重试</td></tr></table><h4>约定</h4><ul><li>新增错误码先改这份规范，再改代码。</li></ul>",
      source:
        "# API 错误码规范\n\n## 返回格式\n\n- 出错时统一返回 `{ code, message }`，`code` 是大写常量。\n- 前端按 `code` 判断，`message` 只给人看。\n\n## 常用错误码\n\n| code              | HTTP | 场景                     |\n| ----------------- | ---- | ------------------------ |\n| AUTH_EXPIRED      | 401  | token 过期，先刷新再重试 |\n| FORBIDDEN         | 403  | 没有权限                 |\n| VALIDATION_FAILED | 422  | 参数不合法               |\n| RATE_LIMITED      | 429  | 限流，按 Retry-After 重试 |\n\n## 约定\n\n- 新增错误码先改这份规范，再改代码。\n",
      size: "1.2 KB",
      view: "预览",
      raw: "源码",
      download: "下载",
      dock: "在右侧栏打开：一边看一边发消息",
      undock: "放大成弹窗",
      maximize: "放大预览",
      restore: "还原大小",
      close: "关闭预览",
    },
    chat: {
      steps: ["读取房间里的上下文", "思考中…"],
      reply: (agent) =>
        `收到。这是首页的演示，所以我只回这一句；真实使用时，${agent} 会在这个房间的工作区里动手，过程实时显示，你可以随时插话或停止。`,
    },
    term: {
      hint: "演示终端：试试 pnpm test、ls、git log",
      unknown: (command) => `zsh: 演示终端不认识「${command}」，试试 pnpm test、ls、git log`,
      ls: "README.md  package.json  pnpm-lock.yaml  src  tests  .github",
      git: "3f9c2e1 fix(auth): 并发刷新 token 合并成一次\n8a41d07 test(e2e): 每个 worker 用随机端口\nc5e7b92 docs: API 错误码规范",
      test: testOutput,
    },
    head: {
      rooms: "收起或展开房间列表",
      side: "收起或展开成员与白板",
      studio3d: "3D 房间",
      chatView: "对话流",
      topic: "新话题",
      artifacts: "产物",
      code: "代码",
      share: "分享",
      cancel: "取消",
    },
    studio3d: {
      day: "日间",
      night: "夜间",
      altDay: "SuperHive 3D 房间日间演示视图：多运行时 Agent 正在独立工位和圆桌中协同工作",
      altNight: "SuperHive 3D 房间夜间演示视图：多运行时 Agent 正在独立工位和圆桌中协同工作",
      caption: "真实客户端里可点击任意工位看实时输出、拖拽平移与缩放，随时切回对话流",
    },
    topic: { title: "新话题", note: "之前的消息不再作为 Agent 的上下文" },
    artifacts: {
      title: "产物",
      search: "搜索文件名",
      kinds: "类型",
      all: "全部",
      images: "图片",
      files: "文件",
      back: "返回",
      items: [
        { name: "API 错误码规范.md", kind: "file", meta: "1.2 KB · claude · #web", who: "claude" },
        {
          name: "登录-401-改前.png",
          kind: "image",
          meta: "186 KB · claude-2 · #api",
          who: "claude-2",
          art: "before",
        },
        {
          name: "登录-401-改后.png",
          kind: "image",
          meta: "179 KB · claude-2 · #api",
          who: "claude-2",
          art: "after",
        },
        {
          name: "e2e-repeat-20.log",
          kind: "file",
          meta: "3.4 KB · claude-2 · #api",
          who: "claude-2",
        },
      ],
      imageNote: "claude-2 在浏览器里连点 50 次登录，改前改后各截一张。",
      badge: { before: "401 × 7 / 50", after: "401 × 0 / 50" },
    },
    code: {
      title: "工作区",
      branch: "feat/codex-token-refresh",
      tabs: ["改动", "文件树", "最近提交"],
      against: "相对 main",
      summary: "1 个提交 · 3 个文件",
      changes: [
        {
          path: "src/auth/refresh.ts",
          dir: "src/auth",
          flag: "M",
          add: 6,
          del: 2,
          diff: [
            "@@ -12,9 +12,13 @@ export async function refreshToken(userId: string) {",
            "+const inflight = new Map<string, Promise<Tokens>>();",
            "+",
            " export async function refreshToken(userId: string) {",
            "-  const tokens = await issueTokens(userId);",
            "-  return tokens;",
            "+  // 同一用户同时只刷新一次，其余请求等同一个结果",
            "+  const pending = inflight.get(userId) ?? issueTokens(userId);",
            "+  inflight.set(userId, pending);",
            "+  return pending.finally(() => inflight.delete(userId));",
            " }",
          ],
        },
        {
          path: "src/auth/session.ts",
          dir: "src/auth",
          flag: "M",
          add: 1,
          del: 1,
          diff: [
            "@@ -30,6 +30,6 @@ export async function withSession(req: Request) {",
            "   if (isExpired(req.token)) {",
            "-    req.token = await issueTokens(req.userId);",
            "+    req.token = await refreshToken(req.userId);",
            "   }",
          ],
        },
        {
          path: "src/auth/refresh.test.ts",
          dir: "src/auth",
          flag: "A",
          add: 7,
          del: 0,
          diff: [
            "@@ -0,0 +1,7 @@",
            '+import { refreshToken } from "./refresh";',
            "+",
            '+test("50 个并发请求只刷新一次", async () => {',
            '+  const results = await Promise.all(range(50).map(() => refreshToken("u1")));',
            "+  expect(issueTokens).toHaveBeenCalledTimes(1);",
            "+  expect(new Set(results).size).toBe(1);",
            "+});",
          ],
        },
      ],
      tree: [
        { path: "src", depth: 0, dir: true },
        { path: "auth", depth: 1, dir: true },
        {
          path: "refresh.ts",
          depth: 2,
          body: "const inflight = new Map<string, Promise<Tokens>>();\n\nexport async function refreshToken(userId: string) {\n  const pending = inflight.get(userId) ?? issueTokens(userId);\n  inflight.set(userId, pending);\n  return pending.finally(() => inflight.delete(userId));\n}",
        },
        {
          path: "session.ts",
          depth: 2,
          body: "export async function withSession(req: Request) {\n  if (isExpired(req.token)) {\n    req.token = await refreshToken(req.userId);\n  }\n  return req;\n}",
        },
        { path: "routes", depth: 1, dir: true },
        {
          path: "login.ts",
          depth: 2,
          body: 'router.post("/login", async (req, res) => {\n  const user = await verify(req.body);\n  res.json(await issueTokens(user.id));\n});',
        },
        { path: "README.md", depth: 0, body: "# api\n\n演示仓库：登录、会话和 token 刷新。" },
        {
          path: "package.json",
          depth: 0,
          body: '{\n  "name": "api",\n  "scripts": { "test": "vitest run", "test:e2e": "playwright test" }\n}',
        },
      ],
      commits: [
        {
          hash: "3f9c2e1",
          text: "fix(auth): 并发刷新 token 合并成一次",
          who: "codex",
          when: "刚刚",
        },
        {
          hash: "8a41d07",
          text: "test(e2e): 每个 worker 用随机端口",
          who: "claude-2",
          when: "1 小时前",
        },
        { hash: "c5e7b92", text: "docs: API 错误码规范", who: "claude", when: "昨天" },
        { hash: "41be0aa", text: "chore: 升级 vitest 到 3.2", who: "codex-3", when: "3 天前" },
      ],
      pick: "选一个文件查看",
    },
    share: {
      selected: (count) => `已选 ${count} 条`,
      all: "全选",
      copy: "复制 Markdown",
      download: "下载 .md",
      image: "导出图片",
      exit: "退出",
      copied: "已复制到剪贴板",
      downloaded: "已下载",
      imageNote: "导出图片请在客户端里试",
      empty: "先点选几条消息",
    },
    tips: {
      studio3d: "切到 3D 房间看看工位和圆桌",
      artifacts: "房间里的图片和文件都在这",
      code: "看工作区的改动和文件",
      option: "点一个选项，回答 Agent",
      stop: "停止这一轮",
      composer: "输入 @ 选一个 Agent，发条消息",
      terminal: "打开内置终端",
      progress: "看看白板上的进展",
      room: "去 #web 看交回的成果",
      feishu: "飞书群里的消息也在这",
      file: "点开文件，在右侧预览",
    },
    now: "刚刚",
    elapsed: (seconds) =>
      seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`,
  },
  en: {
    label: "Interactive SuperHive demo (demo data)",
    newRoom: "New",
    search: "Search",
    mentions: "Mentions",
    tasks: "Agent tasks",
    incidents: "Incidents",
    schedules: "Scheduled",
    connectors: "Connectors",
    roomsTitle: "Rooms",
    rooms: [
      { id: "api", name: "api", members: roomMembers.api },
      { id: "web", name: "web", members: roomMembers.web },
      { id: "infra", name: "infra", members: roomMembers.infra },
      { id: "release", name: "release", members: roomMembers.release },
    ],
    online: (count) => `${count} online`,
    offline: (count) => `Offline · ${count}`,
    feishu: {
      title: "Feishu",
      rooms: [
        {
          id: "fs-checkout",
          name: "Checkout",
          members: roomMembers["fs-checkout"],
          chatter: [
            { who: "Lin", text: "New coupon design is in the group notice", time: "13:31" },
            { who: "Zhao", text: "Got it, will check this afternoon", time: "13:36" },
          ],
          ask: {
            who: "Wang",
            text: "@claude is discount in checkout API v2 in cents or yuan?",
            time: "13:40",
          },
          agent: "claude",
          reply: "Cents. The frontend formats only for display; added to the price spec.",
          replyTime: "13:42",
        },
        {
          id: "fs-support",
          name: "Support",
          members: roomMembers["fs-support"],
          unread: true,
          chatter: [
            { who: "Sun", text: "12 more refund tickets today", time: "14:02" },
            { who: "Wu", text: "Mostly iOS 15 users", time: "14:09" },
            { who: "He", text: "Got two more here", time: "14:15" },
          ],
          ask: {
            who: "Sun",
            text: "@codex users say the refund page goes blank. Can you check?",
            time: "14:20",
          },
          agent: "codex",
          reply: "Reproduced: iOS 15 lacks structuredClone. Swapped it out, commit a17c3d0.",
          replyTime: "14:31",
        },
        {
          id: "fs-daily",
          name: "Daily ops",
          members: roomMembers["fs-daily"],
          unread: true,
          bot: {
            who: "Daily Digest",
            text: "[Daily] 1,284 new users yesterday, day-1 retention 41%.",
            time: "09:00",
          },
          chatter: [
            { who: "Xu", text: "Retention dipped again", time: "09:05" },
            { who: "Zhao", text: "Probably the paid channels", time: "09:08" },
          ],
          ask: { who: "Xu", text: "@gemini break retention down by channel", time: "09:12" },
          agent: "gemini",
          reply: "Done: organic 46%, paid 33%, referrals 52%.",
          replyTime: "09:16",
        },
        {
          id: "fs-oncall",
          name: "On-call",
          members: roomMembers["fs-oncall"],
          chatter: [
            { who: "Zhao", text: "Release window is 8 pm tonight", time: "14:40" },
            { who: "Wang", text: "I'll watch the alerts", time: "14:44" },
          ],
          ask: {
            who: "Zhao",
            text: "@grok we ship at 8. Run the smoke tests first.",
            time: "14:52",
          },
          agent: "grok",
          reply: "Smoke tests 42/42 passed. Good to ship.",
          replyTime: "14:58",
        },
      ],
      label: (count, unread) =>
        `Feishu, ${count} ${count === 1 ? "room" : "rooms"}${
          unread ? `, ${unread} with unread messages` : ""
        }`,
      unread: "Unread messages",
      via: "From Feishu",
      viaGroup: "From a Feishu group",
      bot: "Bot",
      fold: (count) => `${count} group ${count === 1 ? "message" : "messages"}`,
      people: (names, total) =>
        total > names.length
          ? `${names.join(", ")} and others (${total} ${total === 1 ? "person" : "people"})`
          : names.join(", "),
      expand: "Expand",
      collapse: "Collapse",
      guest: "Guest",
      colors: {
        Lin: "#22a06b",
        Zhao: "#a855f7",
        Wang: "#dc4c4c",
        Sun: "#0d9488",
        Wu: "#d97706",
        He: "#3b82f6",
        Xu: "#db2777",
        "Daily Digest": "#6366f1",
      },
    },
    me: "Rong",
    meNote: "Current identity",
    terminal: "Terminal",
    members: "Members",
    currentTasks: "Current tasks",
    onlineMembers: "Online members",
    otherMembers: "Also online",
    progress: "Progress",
    local: "Local",
    lead: "Lead",
    human: "Human",
    memberList: enMembers,
    board: [
      {
        slot: "In progress",
        items: [
          {
            key: "token-refresh-race",
            text: "Random 401s on login: concurrent token refreshes revoke each other. Investigating.",
            who: "codex",
          },
          {
            key: "e2e-flaky",
            text: "e2e times out now and then in CI. Checking for port clashes.",
            who: "claude-2",
          },
        ],
      },
      {
        slot: "Ready",
        items: [
          {
            key: "error-codes",
            text: "API error code spec delivered for frontend and backend.",
            who: "claude",
          },
        ],
      },
    ],
    boardDone: {
      key: "token-refresh-race",
      text: "Concurrent refreshes per user now merge into one. Commit 3f9c2e1, tests 19/19.",
      who: "codex",
    },
    composer: "Send a message, type @ to pick a member…",
    send: "Send",
    noMatch: "No matching members",
    status: {
      waiting: "Waiting for you",
      running: "Running",
      done: "Done",
      stopping: "Stopping…",
      stopped: "Stopped",
      stop: "Stop",
      details: "Details",
    },
    agentTag: "Agent",
    api: {
      loginTask: "Login 401s",
      ciTask: "CI timeouts",
      ask: "@codex login returns a 401 now and then. Can you check whether token refresh has a race?",
      question:
        "@Rong Found it: when two requests see an expired token at once, each refreshes, and the second revokes the refresh token the first just got, so the first request 401s. Which fix?",
      options: [
        "Merge concurrent refreshes per user (singleflight)",
        "Keep the old refresh token valid for 30 seconds",
        "Leave the server alone; serialize refreshes on the client",
      ],
      single: "Single choice",
      waiting: "Waiting for your answer",
      answered: "Answered",
      zhou: "@claude-2 e2e times out now and then in CI. Could it be a port clash?",
      claude2Steps: [
        "Read .github/workflows/ci.yml",
        "Run pnpm test:e2e --repeat 20",
        "3 of 20 runs hit EADDRINUSE :4000",
        "Edit tests/e2e/setup.ts · random port per worker",
        "Run pnpm test:e2e --repeat 20",
        "20/20 passed",
      ],
      claude2Reply:
        "Several e2e workers were fighting over port 4000. Each worker now gets a random port; 20 runs in a row pass.",
      codexSteps: [
        "Read src/auth/refresh.ts",
        "Edit src/auth/refresh.ts · merge refreshes per user",
        "Add src/auth/refresh.test.ts · 50 concurrent requests",
        "Run pnpm vitest run src/auth",
        "Commit 3f9c2e1 fix(auth): merge concurrent token refreshes",
      ],
      codexReply:
        "Done: concurrent refreshes per user merge into one, and 50 concurrent requests no longer 401. Commit 3f9c2e1, tests 19/19, logged on the whiteboard.",
      stoppedNote: "This turn was stopped. Changes already made are not rolled back.",
    },
    web: {
      ask: "@claude write up our API error codes as a one-page spec for frontend and backend.",
      reply:
        "Done, see the attachment: errors always return { code, message } with code as an uppercase constant; the common ones are listed with their HTTP status. Frontend branches on code, never on the message.",
      file: "api-error-codes.md",
      fileMeta: "1.2 KB · click to preview",
      previewTitle: "API error codes",
      previewBody:
        "<h4>Response shape</h4><ul><li>Errors always return <code>{ code, message }</code>; <code>code</code> is an uppercase constant.</li><li>Frontend branches on <code>code</code>; <code>message</code> is for people.</li></ul><h4>Common codes</h4><table><tr><th>code</th><th>HTTP</th><th>When</th></tr><tr><td>AUTH_EXPIRED</td><td>401</td><td>Token expired; refresh, then retry</td></tr><tr><td>FORBIDDEN</td><td>403</td><td>No permission</td></tr><tr><td>VALIDATION_FAILED</td><td>422</td><td>Invalid parameters</td></tr><tr><td>RATE_LIMITED</td><td>429</td><td>Throttled; retry after Retry-After</td></tr></table><h4>Rules</h4><ul><li>Add new codes to this spec first, then to the code.</li></ul>",
      source:
        "# API error codes\n\n## Response shape\n\n- Errors always return `{ code, message }`; `code` is an uppercase constant.\n- Frontend branches on `code`; `message` is for people.\n\n## Common codes\n\n| code              | HTTP | When                               |\n| ----------------- | ---- | ---------------------------------- |\n| AUTH_EXPIRED      | 401  | Token expired; refresh, then retry |\n| FORBIDDEN         | 403  | No permission                      |\n| VALIDATION_FAILED | 422  | Invalid parameters                 |\n| RATE_LIMITED      | 429  | Throttled; retry after Retry-After |\n\n## Rules\n\n- Add new codes to this spec first, then to the code.\n",
      size: "1.2 KB",
      view: "Preview",
      raw: "Source",
      download: "Download",
      dock: "Open in side panel: read while you chat",
      undock: "Open as dialog",
      maximize: "Enlarge preview",
      restore: "Restore size",
      close: "Close preview",
    },
    chat: {
      steps: ["Reading the room's context", "Thinking…"],
      reply: (agent) =>
        `Got it. This is the homepage demo, so this is all I'll say. For real, ${agent} would work in this room's workspace with every step shown live, and you could steer or stop at any time.`,
    },
    term: {
      hint: "Demo terminal: try pnpm test, ls, git log",
      unknown: (command) =>
        `zsh: the demo terminal doesn't know "${command}". Try pnpm test, ls, git log`,
      ls: "README.md  package.json  pnpm-lock.yaml  src  tests  .github",
      git: "3f9c2e1 fix(auth): merge concurrent token refreshes\n8a41d07 test(e2e): random port per worker\nc5e7b92 docs: API error code spec",
      test: testOutput,
    },
    head: {
      rooms: "Show or hide the room list",
      side: "Show or hide members and whiteboard",
      studio3d: "3D Room",
      chatView: "Chat",
      topic: "New topic",
      artifacts: "Artifacts",
      code: "Code",
      share: "Share",
      cancel: "Cancel",
    },
    studio3d: {
      day: "Day",
      night: "Night",
      altDay: "SuperHive 3D Room daylight preview showing agents working at desks and roundtables",
      altNight: "SuperHive 3D Room night preview showing agents working at desks and roundtables",
      caption:
        "In the real app, click any desk for live output, pan and zoom, or switch back to chat anytime",
    },
    topic: { title: "New topic", note: "Earlier messages are no longer agent context" },
    artifacts: {
      title: "Artifacts",
      search: "Search file names",
      kinds: "Type",
      all: "All",
      images: "Images",
      files: "Files",
      back: "Back",
      items: [
        { name: "api-error-codes.md", kind: "file", meta: "1.2 KB · claude · #web", who: "claude" },
        {
          name: "login-401-before.png",
          kind: "image",
          meta: "186 KB · claude-2 · #api",
          who: "claude-2",
          art: "before",
        },
        {
          name: "login-401-after.png",
          kind: "image",
          meta: "179 KB · claude-2 · #api",
          who: "claude-2",
          art: "after",
        },
        {
          name: "e2e-repeat-20.log",
          kind: "file",
          meta: "3.4 KB · claude-2 · #api",
          who: "claude-2",
        },
      ],
      imageNote: "claude-2 hit login 50 times in the browser, before and after the fix.",
      badge: { before: "401 × 7 / 50", after: "401 × 0 / 50" },
    },
    code: {
      title: "Workspace",
      branch: "feat/codex-token-refresh",
      tabs: ["Changes", "Files", "Recent commits"],
      against: "vs main",
      summary: "1 commit · 3 files",
      changes: [
        {
          path: "src/auth/refresh.ts",
          dir: "src/auth",
          flag: "M",
          add: 6,
          del: 2,
          diff: [
            "@@ -12,9 +12,13 @@ export async function refreshToken(userId: string) {",
            "+const inflight = new Map<string, Promise<Tokens>>();",
            "+",
            " export async function refreshToken(userId: string) {",
            "-  const tokens = await issueTokens(userId);",
            "-  return tokens;",
            "+  // one refresh per user at a time; others await the same result",
            "+  const pending = inflight.get(userId) ?? issueTokens(userId);",
            "+  inflight.set(userId, pending);",
            "+  return pending.finally(() => inflight.delete(userId));",
            " }",
          ],
        },
        {
          path: "src/auth/session.ts",
          dir: "src/auth",
          flag: "M",
          add: 1,
          del: 1,
          diff: [
            "@@ -30,6 +30,6 @@ export async function withSession(req: Request) {",
            "   if (isExpired(req.token)) {",
            "-    req.token = await issueTokens(req.userId);",
            "+    req.token = await refreshToken(req.userId);",
            "   }",
          ],
        },
        {
          path: "src/auth/refresh.test.ts",
          dir: "src/auth",
          flag: "A",
          add: 7,
          del: 0,
          diff: [
            "@@ -0,0 +1,7 @@",
            '+import { refreshToken } from "./refresh";',
            "+",
            '+test("50 concurrent requests refresh once", async () => {',
            '+  const results = await Promise.all(range(50).map(() => refreshToken("u1")));',
            "+  expect(issueTokens).toHaveBeenCalledTimes(1);",
            "+  expect(new Set(results).size).toBe(1);",
            "+});",
          ],
        },
      ],
      tree: [
        { path: "src", depth: 0, dir: true },
        { path: "auth", depth: 1, dir: true },
        {
          path: "refresh.ts",
          depth: 2,
          body: "const inflight = new Map<string, Promise<Tokens>>();\n\nexport async function refreshToken(userId: string) {\n  const pending = inflight.get(userId) ?? issueTokens(userId);\n  inflight.set(userId, pending);\n  return pending.finally(() => inflight.delete(userId));\n}",
        },
        {
          path: "session.ts",
          depth: 2,
          body: "export async function withSession(req: Request) {\n  if (isExpired(req.token)) {\n    req.token = await refreshToken(req.userId);\n  }\n  return req;\n}",
        },
        { path: "routes", depth: 1, dir: true },
        {
          path: "login.ts",
          depth: 2,
          body: 'router.post("/login", async (req, res) => {\n  const user = await verify(req.body);\n  res.json(await issueTokens(user.id));\n});',
        },
        {
          path: "README.md",
          depth: 0,
          body: "# api\n\nDemo repository: login, sessions and token refresh.",
        },
        {
          path: "package.json",
          depth: 0,
          body: '{\n  "name": "api",\n  "scripts": { "test": "vitest run", "test:e2e": "playwright test" }\n}',
        },
      ],
      commits: [
        {
          hash: "3f9c2e1",
          text: "fix(auth): merge concurrent token refreshes",
          who: "codex",
          when: "just now",
        },
        {
          hash: "8a41d07",
          text: "test(e2e): random port per worker",
          who: "claude-2",
          when: "1 hour ago",
        },
        { hash: "c5e7b92", text: "docs: API error code spec", who: "claude", when: "yesterday" },
        { hash: "41be0aa", text: "chore: bump vitest to 3.2", who: "codex-3", when: "3 days ago" },
      ],
      pick: "Pick a file to view",
    },
    share: {
      selected: (count) => `${count} selected`,
      all: "Select all",
      copy: "Copy Markdown",
      download: "Download .md",
      image: "Export image",
      exit: "Exit",
      copied: "Copied to clipboard",
      downloaded: "Downloaded",
      imageNote: "Try image export in the app",
      empty: "Select a few messages first",
    },
    tips: {
      studio3d: "Switch to the 3D Room view",
      artifacts: "Every image and file in the room",
      code: "See workspace changes and files",
      option: "Pick an option to answer the agent",
      stop: "Stop this turn",
      composer: "Type @ to pick an agent and send a message",
      terminal: "Open the built-in terminal",
      progress: "See progress on the whiteboard",
      room: "See the file in #web",
      feishu: "Read a Feishu chat",
      file: "Open the file in the side panel",
    },
    now: "now",
    elapsed: (seconds) =>
      seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`,
  },
};

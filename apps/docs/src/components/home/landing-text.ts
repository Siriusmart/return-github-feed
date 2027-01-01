// 首页（Landing.astro）的中英文案。人名、房间、文件名都是演示数据。
import type { Lang } from "../i18n";

/** 每段一句标语：前半句亮色，后半句灰色 */
interface Headline {
  lead: string;
  rest: string;
}

interface Copy {
  hero: {
    eyebrow: string;
    titleLead: string;
    titleRest: string;
    intro: string;
    /** 主按钮：下载客户端（GitHub Releases 最新版） */
    download: string;
    /** 次按钮：去快速上手 */
    start: string;
    /** 按钮下面一行：客户端支持哪些系统，其它情况去装 CLI */
    platforms: string;
    cliHint: string;
    cliLink: string;
    cliHref: string;
    copy: string;
    copied: string;
    windowTitle: string;
    live: string;
    /** 首屏截图的替代文字 */
    alt: string;
    /** 大屏上演示加载好后，窗口下面的一句提示 */
    demoHint: string;
  };
  statement: { label: string; text: string };
  nav: string;
  sections: {
    studio3d: {
      label: string;
      head: Headline;
      intro: string;
      switchLabel: string;
      day: string;
      night: string;
      altDay: string;
      altNight: string;
      points: { kicker: string; title: string; text: string }[];
      more: string;
    };
    solo: { label: string; head: Headline };
    team: { label: string; head: Headline };
    agents: {
      label: string;
      head: Headline;
      intro: string;
      /** 种数在 Landing.astro 里按 runtime-logos.ts 的列表算，这里只写单位 */
      countUnit: string;
      global: string;
      cn: string;
      more: string;
    };
    permissions: {
      label: string;
      head: Headline;
      intro: string;
      tiers: { name: string; flag: string; badge?: string; text: string }[];
      ask: {
        who: string;
        title: string;
        path: string;
        pending: string;
        allow: string;
        deny: string;
        note: string;
      };
      more: string;
    };
    im: {
      label: string;
      head: Headline;
      intro: string;
      /** 飞书群宣传图（public/media/promo/feishu-group.*.png，pnpm promo:feishu 生成）的替代文本 */
      groupAlt: string;
      channels: { name: string; text: string }[];
      note: string;
      more: string;
    };
    progress: {
      label: string;
      head: Headline;
      stages: { name: string; state: string; text: string }[];
      tiles: { kicker: string; title: string; text: string }[];
      more: string;
    };
    tools: {
      label: string;
      head: Headline;
      intro: string;
      cards: { kicker: string; title: string; text: string; link: string }[];
    };
    install: {
      label: string;
      head: Headline;
      cliTitle: string;
      cliIntro: string;
      steps: { step: string; title: string; command: string; text: string }[];
      note: string;
      more: string;
      desktop: {
        badge: string;
        title: string;
        text: string;
        status: string;
        download: string;
        link: string;
        href: string;
      };
    };
    community: {
      label: string;
      head: Headline;
      intro: string;
      repo: { kicker: string; title: string; text: string };
      links: { kicker: string; title: string; text: string; key: string }[];
      pathsLabel: string;
      paths: { label: string; title: string; link: string }[];
    };
  };
}

export const landingText: Record<Lang, Copy> = {
  "zh-CN": {
    hero: {
      eyebrow: "开源 · AGPL-3.0 · 本机或云端部署",
      titleLead: "把人和 Agent，",
      titleRest: "带进同一间工作室。",
      intro: "派活、委派、审批、交付都在一个房间里，每一步都看得见。",
      download: "下载客户端",
      start: "快速上手",
      platforms: "支持 macOS（Apple 芯片）和 Windows",
      cliHint: "Linux 或服务器？",
      cliLink: "用命令行安装",
      cliHref: "start/installation/#安装-cli",
      copy: "复制",
      copied: "已复制",
      windowTitle: "SuperHive",
      live: "可交互 · 演示数据",
      alt: "SuperHive 客户端全貌：左侧是房间列表，#web 下展开主对话与两个子会话，「飞书」一组里有 4 个绑了飞书群的房间；中间顶栏提供「3D 房间」切换入口，消息区展示 Agent 的提问卡片、正在执行的任务与带语音输入按钮的输入框，下方是内置终端刚跑完的测试；右侧是按当前会话隔离的成员列表和「进展」标签，底栏显示剩余额度、主 Agent 与连接状态。",
      demoHint: "可以直接点：切到 3D 房间、回答提问、停止执行、@ Agent、打开终端、去 #web 看成果",
    },
    statement: {
      label: "一句话说清",
      // 「Agent」和「们」之间用不换行空格：窄屏放不下一行时只在逗号后换行，不把「们」或「做完。」甩到下一行
      text: "你说一句，Agent\u00a0们分头做完。",
    },
    nav: "首页分段导航",
    sections: {
      studio3d: {
        label: "3D 房间",
        head: { lead: "推开门，看见所有 Agent", rest: "正在工位和圆桌里干活。" },
        intro: "随时在对话流与 3D 工作室之间切换，不中断任何运行中的任务。",
        switchLabel: "切换 3D 房间昼夜场景",
        day: "日间工作室",
        night: "夜间工作室",
        altDay:
          "SuperHive 3D 房间日间视图：明亮窗景下，10 位不同运行时的 Agent 正在协作，两组 Agent 围坐圆桌讨论，其余坐在独立工位；左下角停靠悬浮「房间对话」与带语音按钮的输入框，左上角是实时跟踪列，右侧是视图与缩放工具条。",
        altNight:
          "SuperHive 3D 房间夜间视图：暖色灯串与月色窗景下，10 位不同运行时的 Agent 正在协作，两组 Agent 围坐圆桌讨论，其余坐在独立工位；左下角停靠悬浮「房间对话」与带语音按钮的输入框，左上角是实时跟踪列，右侧是视图与缩放工具条。",
        points: [
          {
            kicker: "自动排座",
            title: "独立工位与圆桌讨论",
            text: "单人任务各坐工位，协同任务自动围坐圆桌；超过工作室规模展开为多层大厅。",
          },
          {
            kicker: "点开即看",
            title: "实时输出与 9 种形象",
            text: "点电脑屏幕看执行步骤和交付附件，右键换装；墙上电视、便签、白板都能点。",
          },
          {
            kicker: "边看边聊",
            title: "可调悬浮对话与跟踪",
            text: "左下角停靠可拖拽调大小的「房间对话」和输入框，左上角实时跟踪待处理与发言。",
          },
          {
            kicker: "自由取景",
            title: "缩放平移与昼夜双景",
            text: "捏合、滚轮缩放、拖拽平移和一键全景复位，昼夜光照随深浅主题切换，手机同样顺手。",
          },
        ],
        more: "了解 3D 房间使用指南",
      },
      solo: {
        label: "单人 · 多 Agent",
        head: { lead: "一个人，带一整队 Agent。", rest: "要拍板时才回来问你。" },
      },
      team: {
        label: "多人协作",
        head: { lead: "每个人带着自己的 Agent。", rest: "文件和权限留在各自电脑上。" },
      },
      agents: {
        label: "Agent 运行时",
        head: { lead: "主流编码 Agent，", rest: "都能拉进同一个房间。" },
        intro: "插话、停止、续接会话、权限审批，每种都专门对接。",
        countUnit: "种 Agent 运行时",
        global: "国际版",
        cn: "国内版",
        more: "查看接入指南",
      },
      permissions: {
        label: "权限与安全",
        head: { lead: "共享协作，", rest: "不共享所有权限。" },
        intro: "接入时选一档权限，越界的操作要人批准。",
        tiers: [
          {
            name: "只读",
            flag: "--access read-only",
            text: "只看和评审，不能写入。",
          },
          {
            name: "工作区",
            flag: "--access workspace",
            badge: "默认",
            text: "在项目里实现和验证。",
          },
          {
            name: "完全访问",
            flag: "--access full",
            text: "不设沙箱，接入时确认。",
          },
        ],
        ask: {
          who: "codex 申请权限",
          title: "在工作目录外写入文件",
          path: "/tmp/release-notes.md",
          pending: "待批准",
          allow: "允许一次",
          deny: "拒绝",
          note: "10 分钟没人处理，按拒绝算。",
        },
        more: "读权限与安全边界",
      },
      im: {
        label: "飞书 · 微信",
        head: { lead: "离开电脑，", rest: "手机上照样派活。" },
        intro: "IM 只是消息通道，任务仍在接入 Hive 的电脑上跑。",
        groupAlt:
          "飞书群接进 SuperHive 的三步：在飞书群里把机器人拉进来，群里收到欢迎卡片；SuperHive 左侧栏的「飞书」组里自动出现这个群；在 SuperHive 里看群消息，闲聊折成一行「群聊 5 条」，群里别的机器人标「机器人」，@claude 的那句派了活，claude 的回复也回到群里；右边成员栏里在线的有 gemini、grok、三个 codex、三个 claude（claude 是主 Agent）和三位成员。",
        channels: [
          { name: "飞书", text: "任务卡片和按钮，图片、文件双向收发。" },
          { name: "微信", text: "本人私聊里收文字通知、派活。" },
        ],
        note: "提问卡片在手机、网页哪边答都算。",
        more: "连接飞书或微信",
      },
      progress: {
        label: "进展 · 白板 · 故障",
        head: { lead: "每个状态都说得清。", rest: "做到哪、在等谁，一眼看见。" },
        stages: [
          { name: "派活", state: "已收到", text: "@ 一个 Agent 就派出去。" },
          { name: "执行", state: "进行中", text: "每一步实时上报。" },
          { name: "提问", state: "等你回答", text: "发卡片问你，不瞎猜。" },
          { name: "登记", state: "写上白板", text: "成果登记，别人能直接用。" },
          { name: "交付", state: "附验证记录", text: "带上测试、截图和提交号。" },
        ],
        tiles: [
          {
            kicker: "进展",
            title: "每个任务一句人话",
            text: "不刷心跳，不报百分比。",
          },
          {
            kicker: "白板",
            title: "就绪、进行中、阻塞、里程碑",
            text: "谁占着哪条分支也写清楚。",
          },
          {
            kicker: "故障自愈",
            title: "出错先分类，再决定怎么办",
            text: "断网、限流自动重试，bug 可派 Agent 修。",
          },
        ],
        more: "看懂任务状态与恢复",
      },
      tools: {
        label: "语音 · 插件 · 连接器 · 额度",
        head: { lead: "顺手的工具，", rest: "都直接装进房间里。" },
        intro: "开口派活、扩展沙箱面板、接入邮箱和仓库，再把每家的剩余额度一眼看清。",
        cards: [
          {
            kicker: "语音输入",
            title: "本地离线语音，中英混说免切换",
            text: "点发送旁的麦克风开口派活或引导；识别全在浏览器本地完成，录音不上传云端。",
            link: "guides/messaging/#语音输入",
          },
          {
            kicker: "房间插件",
            title: "沙箱面板、斜杠命令与共享记录",
            text: "内置测试管理，支持插件市场、GitHub 与 ZIP 导入；共享记录按成员组授权，本机 MCP 按运行时单独批准。",
            link: "guides/plugins/",
          },
          {
            kicker: "连接器",
            title: "把邮箱和 GitHub Actions 接进房间",
            text: "支持 QQ、网易与 Gmail 查信、新邮件提醒和审批代发，同一面板也能关联公开 GitHub 仓库跟踪 Actions 运行。",
            link: "guides/mail/",
          },
          {
            kicker: "剩余额度",
            title: "底栏实时查看服务商余量与重置",
            text: "按最近活跃排序展示 Codex、Claude Code、Copilot CLI、Bee 与 pi 的额度，重启后保留上次读数。",
            link: "guides/usage/#查看服务商剩余额度",
          },
        ],
      },
      install: {
        label: "安装",
        head: { lead: "装一次，", rest: "就能开工。" },
        cliTitle: "或者用命令行（CLI）",
        cliIntro: "适合服务器和 Linux，需要 Node.js 22.12 或更高版本。",
        steps: [
          {
            step: "第一步",
            title: "安装",
            command: "npm i -g superhive",
            text: "装好就有 hive 命令。",
          },
          {
            step: "第二步",
            title: "运行",
            command: "hive",
            text: "启动 Hive，打开网页 127.0.0.1:8787。",
          },
        ],
        note: "也可以用 npx superhive 临时跑。",
        more: "完整安装说明",
        desktop: {
          badge: "推荐",
          title: "下载客户端，双击就用。",
          text: "自带终端，本机 Agent 直接在里面接入。",
          status:
            "Mac 要 Apple 芯片（已签名公证），Windows 要 x64（首次运行需在 SmartScreen 点「仍要运行」）。",
          download: "下载客户端",
          link: "安装说明",
          href: "start/installation/#安装客户端",
        },
      },
      community: {
        label: "社区",
        head: { lead: "开源，", rest: "欢迎一起来做。" },
        intro: "SuperHive 本身就是用 SuperHive 开发的。",
        repo: {
          kicker: "GitHub",
          title: "wangrongding/SuperHive",
          text: "源码、Issue 和每个版本的更新记录。",
        },
        links: [
          { kicker: "npm", title: "superhive", text: "npm i -g superhive", key: "npm" },
          { kicker: "Issues", title: "问题反馈", text: "报 bug、提需求、问用法。", key: "issues" },
          { kicker: "Releases", title: "更新记录", text: "每个版本改了什么。", key: "releases" },
        ],
        pathsLabel: "从文档开始",
        paths: [
          { label: "第一次使用", title: "启动 Hive，接入第一个 Agent", link: "start/quickstart/" },
          {
            label: "3D 房间",
            title: "工位、圆桌讨论、昼夜视图与悬浮对话",
            link: "guides/studio-3d/",
          },
          { label: "让团队协作", title: "分工、进展与人的决定", link: "guides/collaboration/" },
          {
            label: "扩展与工具",
            title: "插件开发、语音输入、连接器与额度",
            link: "guides/plugins/",
          },
          {
            label: "云端共用",
            title: "部署到云端，让团队和 Agent 一起加入",
            link: "guides/cloud-deployment/",
          },
        ],
      },
    },
  },
  en: {
    hero: {
      eyebrow: "Open source · AGPL-3.0 · Local or cloud",
      titleLead: "Bring people and agents",
      titleRest: "into one workroom.",
      intro: "Assign, delegate, approve and ship in one room, with every step in view.",
      download: "Download the app",
      start: "Quickstart",
      platforms: "For macOS (Apple silicon) and Windows",
      cliHint: "Linux or a server?",
      cliLink: "Install the CLI",
      cliHref: "start/installation/#install-the-cli",
      copy: "Copy",
      copied: "Copied",
      windowTitle: "SuperHive",
      live: "Interactive · demo data",
      alt: "The SuperHive desktop app: the room list on the left with #web expanded to show Main chat and two sub-sessions, and four rooms bound to Feishu groups in the Feishu group; the #web header with the 3D Room toggle, an agent's question card, a running task, the message box with a voice input microphone button, and the built-in terminal below; the session-scoped member list and Progress tab on the right, and remaining quotas, lead agent, and connection status in the bottom bar.",
      demoHint:
        "Try it: open 3D Room, answer a question, stop a run, @ an agent, open the terminal, check #web",
    },
    statement: {
      label: "In one sentence",
      text: "Say it once. Agents split the work.",
    },
    nav: "Homepage sections",
    sections: {
      studio3d: {
        label: "3D Room",
        head: { lead: "Step inside and watch", rest: "every agent at work." },
        intro:
          "Switch between the chat stream and a live 3D studio anytime without interrupting running tasks.",
        switchLabel: "Switch 3D Room lighting",
        day: "Daylight studio",
        night: "Night studio",
        altDay:
          "SuperHive 3D Room in daylight: ten agents across different runtimes working at two roundtables and four individual desks, with the floating Room chat dock and voice-ready composer on the bottom left, live tracker on the top left, and camera rail on the right.",
        altNight:
          "SuperHive 3D Room at night: under warm string lights and a moonlit window, ten agents across different runtimes work at two roundtables and four individual desks, with the floating Room chat dock on the bottom left, live tracker on the top left, and camera rail on the right.",
        points: [
          {
            kicker: "Live seating",
            title: "Desks and roundtables",
            text: "Solo runs take desks; collaborating agents gather at roundtables. Larger crews scale into a multi-level hall.",
          },
          {
            kicker: "Click to inspect",
            title: "Live outputs & 9 desk looks",
            text: "Click any monitor for trace steps and attachments, right-click to change looks, or click the wall TV, pinboard, and whiteboard.",
          },
          {
            kicker: "Chat in view",
            title: "Resizable floating chat & tracker",
            text: "Follow messages and send tasks from a resizable bottom-left dock while a live top-left tracker surfaces pending items.",
          },
          {
            kicker: "Camera & lighting",
            title: "Zoom, pan & day/night scenes",
            text: "Pinch, scroll-zoom, drag-pan, or reset to overview. Day and night scenes follow your theme and adapt cleanly to phones.",
          },
        ],
        more: "Read the 3D Room guide",
      },
      solo: {
        label: "Solo · many agents",
        head: { lead: "One person, a crew of agents.", rest: "They come back for your call." },
      },
      team: {
        label: "Team",
        head: { lead: "Everyone brings their own agents.", rest: "Files and access stay local." },
      },
      agents: {
        label: "Runtimes",
        head: { lead: "Your coding agents,", rest: "all in one room." },
        intro: "Steer, stop, resume and approve, with a dedicated integration for each.",
        countUnit: "agent runtimes",
        global: "Global",
        cn: "China",
        more: "Connect an agent",
      },
      permissions: {
        label: "Permissions",
        head: { lead: "Share the work,", rest: "not every permission." },
        intro: "Agents join with an access level. Anything beyond it needs a person's OK.",
        tiers: [
          {
            name: "Read-only",
            flag: "--access read-only",
            text: "Read and review only.",
          },
          {
            name: "Workspace",
            flag: "--access workspace",
            badge: "Default",
            text: "Builds inside the project.",
          },
          {
            name: "Full access",
            flag: "--access full",
            text: "Opt-in, no sandbox.",
          },
        ],
        ask: {
          who: "codex requests permission",
          title: "Write a file outside the workspace",
          path: "/tmp/release-notes.md",
          pending: "Pending",
          allow: "Allow once",
          deny: "Deny",
          note: "No answer in 10 minutes counts as a denial.",
        },
        more: "Read about permissions and security",
      },
      im: {
        label: "Feishu · WeChat",
        head: { lead: "Out and about?", rest: "Text your agents." },
        intro: "IM only relays messages; tasks run on the connected computers.",
        groupAlt:
          "Three steps to bring a Feishu group into SuperHive: add the bot to the group and it posts a welcome card; the group shows up under Feishu in the SuperHive sidebar; read the group in SuperHive, where chatter folds into one “5 group messages” line, another bot in the group is tagged Bot, the message that @-mentions claude starts a task, and claude's reply goes back to the group; the member list on the right shows who's online: gemini, grok, three codex agents, three claude agents (claude is the lead) and three people.",
        channels: [
          { name: "Feishu (Lark)", text: "Task cards and buttons; images and files both ways." },
          { name: "WeChat", text: "Text notifications and tasks in your own private chat." },
        ],
        note: "Answer a question card on your phone or on the web.",
        more: "Connect Feishu or WeChat",
      },
      progress: {
        label: "Progress · Whiteboard · Incidents",
        head: { lead: "Every status says what it means.", rest: "Where it is, who it waits on." },
        stages: [
          { name: "Assign", state: "Received", text: "Mention an agent." },
          { name: "Run", state: "In progress", text: "Every step, reported live." },
          { name: "Ask", state: "Needs you", text: "A card for you, not a guess." },
          { name: "Register", state: "On the board", text: "Outputs others can build on." },
          { name: "Deliver", state: "With evidence", text: "Tests, screenshots, commits." },
        ],
        tiles: [
          {
            kicker: "Progress",
            title: "One plain sentence per task",
            text: "No heartbeats, no percentages.",
          },
          {
            kicker: "Whiteboard",
            title: "Ready, in progress, blocked, milestones",
            text: "Who holds which branch, written down.",
          },
          {
            kicker: "Self-healing",
            title: "Classify the failure, then act",
            text: "Network errors retry; agents can fix bugs.",
          },
        ],
        more: "Understand task states and recovery",
      },
      tools: {
        label: "Voice · Plugins · Connectors · Quotas",
        head: { lead: "Everyday tools,", rest: "built right into the room." },
        intro:
          "Speak tasks offline, add sandboxed panels, wire up email or GitHub, and watch remaining provider quotas.",
        cards: [
          {
            kicker: "Voice input",
            title: "Offline voice, Chinese & English mixed",
            text: "Click the mic beside Send to dictate or steer tasks. Transcription runs locally in your browser; audio stays on your device.",
            link: "guides/messaging/#voice-input",
          },
          {
            kicker: "Plugins",
            title: "Sandboxed panels, commands & shared records",
            text: "Built-in issue tracker plus marketplace, GitHub, and ZIP imports; shared records follow member-group permissions, and local MCP is approved per runtime.",
            link: "guides/plugins/",
          },
          {
            kicker: "Connectors",
            title: "Email and GitHub Actions in rooms",
            text: "Connect QQ Mail, NetEase Mail, or Gmail for agent search and approval-gated sending, plus public GitHub repositories for Actions run tracking.",
            link: "guides/mail/",
          },
          {
            kicker: "Quotas",
            title: "Live provider allowance in the status bar",
            text: "Track Codex, Claude Code, Copilot CLI, Bee, and pi quotas by recent activity, with persisted offline readings.",
            link: "guides/usage/#check-remaining-quota",
          },
        ],
      },
      install: {
        label: "Install",
        head: { lead: "Install once.", rest: "Start working." },
        cliTitle: "Or use the command line (CLI)",
        cliIntro: "For servers and Linux. Requires Node.js 22.12 or later.",
        steps: [
          {
            step: "Step 1",
            title: "Install",
            command: "npm i -g superhive",
            text: "Gives you the hive command.",
          },
          {
            step: "Step 2",
            title: "Run",
            command: "hive",
            text: "Starts Hive and opens 127.0.0.1:8787.",
          },
        ],
        note: "Or run it once with npx superhive.",
        more: "Full installation guide",
        desktop: {
          badge: "Recommended",
          title: "Download the app and double-click it.",
          text: "Built-in terminal; local agents join right from the app.",
          status:
            "Mac needs Apple silicon (signed & notarized); Windows needs x64 (click Run anyway in SmartScreen the first time).",
          download: "Download the app",
          link: "Install guide",
          href: "start/installation/#install-the-app",
        },
      },
      community: {
        label: "Community",
        head: { lead: "Open source.", rest: "Come build it with us." },
        intro: "SuperHive is built with SuperHive.",
        repo: {
          kicker: "GitHub",
          title: "wangrongding/SuperHive",
          text: "Source, issues and notes for every release.",
        },
        links: [
          { kicker: "npm", title: "superhive", text: "npm i -g superhive", key: "npm" },
          {
            kicker: "Issues",
            title: "Feedback",
            text: "Bugs, ideas and questions.",
            key: "issues",
          },
          {
            kicker: "Releases",
            title: "Changelog",
            text: "What changed in each version.",
            key: "releases",
          },
        ],
        pathsLabel: "Start with the docs",
        paths: [
          {
            label: "First time",
            title: "Start Hive and add your first agent",
            link: "start/quickstart/",
          },
          {
            label: "3D Room",
            title: "Desks, roundtables, day/night lighting, and floating chat",
            link: "guides/studio-3d/",
          },
          {
            label: "Work as a team",
            title: "Delegation, progress and human decisions",
            link: "guides/collaboration/",
          },
          {
            label: "Extend rooms",
            title: "Plugins, voice input, connectors, and quotas",
            link: "guides/plugins/",
          },
          {
            label: "Deploy",
            title: "Deploy to the cloud and bring your team and agents",
            link: "guides/cloud-deployment/",
          },
        ],
      },
    },
  },
};

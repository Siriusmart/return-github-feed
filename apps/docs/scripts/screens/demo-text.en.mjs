// 英文界面截图（screens --locale en）用：演示 Server 里的中文演示数据，截图时在页面上换成英文。
// 演示 Server 本身不动；界面文字由网页自己的英文版负责，这里只管人名、消息、白板这些演示内容。
// 匹配按长度从长到短在文字节点里替换；一段 Markdown 被加粗、代码拆开时，按拆开后的片段各写一条。

/** 整个文字节点等于它时才换（头像里的单字） */
export const EXACT = {
  荣: "R",
  周: "Z",
  陈: "C",
  // 规范里的短标题、表头和被加粗、代码拆开的片段，单独成段时才换，免得误伤长句
  分: "cents",
  显示: "Display",
  场景: "Case",
  示例: "Example",
  写法: "How",
  免费: "Free",
  舍入: "Rounding",
  "。": ".",
  里的: "in",
  // 飞书群里的人（头像里的单字）和短回复
  林: "L",
  王: "W",
  赵: "Z",
  孙: "S",
  日: "D",
  结: "C",
  刘: "L",
  何: "H",
  吴: "W",
  郑: "Z",
  高: "G",
  数: "D",
  // 宣传图里房主换成的演示名字（feishu-promo.mjs）
  沈: "S",
  收到: "Got it",
  好: "OK",
};

export const TEXT = {
  公司网关: "Company gateway",
  // 人和 Agent 简介
  荣顶: "Rong",
  周屿: "Zhou",
  陈默: "Chen",
  沈川: "Shen",
  "架构设计与代码 review": "Architecture and code review",
  "写代码、修 bug、补测试": "Code, bug fixes and tests",
  运维脚本与环境巡检: "Ops scripts and environment checks",
  文档与小改动: "Docs and small changes",
  查资料与方案对比: "Research and comparing options",
  页面走查与截图: "UI walkthroughs and screenshots",
  前端页面与交互: "Frontend pages and interactions",
  补测试与回归检查: "Tests and regression checks",
  整理需求和待确认事项: "Requirements and open questions",
  多语言文案与翻译: "Localized copy and translation",
  "周屿的电脑 · 接口联调": "Zhou's computer · API integration",
  "周屿的电脑 · 跑 E2E 测试": "Zhou's computer · E2E tests",
  演示仓库: "Demo repository",

  // #design 交付的规范（Markdown 预览）
  结算页金额显示规范: "Checkout price display guidelines",
  "金额显示规范.md": "price-display-guidelines.md",
  存储与计算: "Storage and calculation",
  金额一律按: "Store every amount in ",
  "存成整数，计算过程中不出现小数。": " as an integer; no decimals during calculation.",
  "只在显示时格式化，接口返回的也是分。": "Format only for display; APIs also return cents.",
  普通金额: "Regular amount",
  "优惠、退款": "Discount, refund",
  负号放在货币符号前: "Minus sign before the currency symbol",
  "不写成「免费」，避免和活动文案混淆": "Don't write “Free”, to avoid confusion with promo copy",
  千分位和货币符号统一用: "Use ",
  "移动端和 PC 端共用": "Mobile and desktop share ",
  "，不各自手拼。": "; don't hand-build strings.",
  "优惠分摊到每件商品时按分四舍五入，差额记到最后一件，合计和订单服务一致。":
    "When spreading a discount across items, round to the cent and put the remainder on the last item, matching the order service.",
  现在有出入的地方: "Current mismatches",
  "移动端结算页手拼「¥」+": "Mobile checkout hand-builds “¥” + ",
  "，没有千分位。": " with no thousands separators.",
  "订单详情页的优惠显示成「- ¥20」，少了小数位。":
    "Order details shows discounts as “- ¥20”, missing decimals.",

  // 白板
  "结算页舍入口径等荣顶三选一，确认后 30 分钟内可提测":
    "Checkout rounding rule waiting for Rong to pick one of three; ready for QA 30 min after",
  "移动端结算页金额格式对齐 PC：千分位加货币符号":
    "Mobile checkout price format matches desktop: separators and currency symbol",
  "登录接口限流做完了，等 review": "Login rate limiting done, awaiting review",
  "首页埋点迁移到新 SDK": "Move home page analytics to the new SDK",
  优惠券叠加后金额变负的问题修好了: "Fixed negative totals when coupons stack",
  "v2.3 发布检查清单过完了，预发环境巡检正常":
    "v2.3 release checklist done; staging checks healthy",
  "结算接口契约定稿，前后端按 v2 字段联调":
    "Checkout API contract final; frontend and backend integrate on v2 fields",
  "fix: 优惠券叠加后金额不再变负": "fix: totals no longer go negative when coupons stack",

  // 故障
  "codex · Bridge 报告这一轮已结束，Server 还在等它的结果":
    "codex · Bridge reported the turn finished, but the Server is still waiting for its result",
  "Bridge 报告这一轮已结束，Server 还在等它的结果；超过 10 分钟没有新进展，已标为卡住":
    "Bridge reported the turn finished, but the Server is still waiting for its result; marked stuck after 10 minutes without progress",
  "调用超时，没交修复": "Invocation timed out; no fix delivered",
  修复合入后同一种错误又出现: "The same error came back after the fix was merged",
  "codex-2 · 上游模型服务出错：503 Service Unavailable":
    "codex-2 · Upstream model service error: 503 Service Unavailable",
  "上游模型服务出错：503 Service Unavailable（已自动重试 3 次）":
    "Upstream model service error: 503 Service Unavailable (retried 3 times automatically)",
  "改动 WebSocket 事件的格式前，先跑 protocol 和 web 的全量测试":
    "Before changing the WebSocket event format, run the full protocol and web test suites",
  "上次只跑了 server 测试，网页收到新事件后报协议校验失败":
    "Last time only the server tests ran, and the web app failed protocol validation on the new event",

  // 对话
  "登录接口加个限流，同一个手机号 1 分钟最多 5 次。":
    "Add rate limiting to the login API: at most 5 attempts per phone number per minute.",
  "给登录限流补回归测试：第 6 次返回 429 和剩余秒数、换个手机号不受影响、1 分钟后恢复。分支 feat/claude-login-rate-limit。":
    "Add regression tests for login rate limiting: the 6th attempt returns 429 with the seconds left, another phone number isn't affected, and it recovers after 1 minute. Branch feat/claude-login-rate-limit.",
  // 回执里的委派原文：分支名单独成段
  "给登录限流补回归测试：第 6 次返回 429 和剩余秒数、换个手机号不受影响、1 分钟后恢复。分支":
    "Add regression tests for login rate limiting: the 6th attempt returns 429 with the seconds left, another phone number isn't affected, and it recovers after 1 minute. Branch",
  "限流我来写；回归测试已经派给 claude-3 并行补，交回后一起给你。":
    "I'll write the rate limiting; regression tests went to claude-3 in parallel, and you'll get both together.",
  "补好了 6 个用例：第 6 次返回 429 和剩余秒数、换号不受影响、1 分钟后恢复、并发请求不会多放行，全部通过，已推到同一分支。":
    "Added 6 test cases: the 6th attempt returns 429 with the seconds left, another number isn't affected, it recovers after 1 minute, and concurrent requests don't slip through. All pass, pushed to the same branch.",
  "限流加好了：按手机号计数，1 分钟 5 次，超出返回 429 和剩余秒数；claude-3 补的 6 个用例都通过了。分支 ":
    "Rate limiting is in: counted per phone number, 5 per minute, over the limit returns 429 with the seconds left; the 6 test cases from claude-3 all pass. Branch ",
  "走查一下移动端结算页和订单详情页的金额显示，有问题的地方截图给我。":
    "walk through how mobile checkout and order details display prices, and send me screenshots of anything off.",
  "走查完了，两张截图见附件：移动端结算页的金额没有千分位（¥1299.00）；订单详情页的优惠显示成「- ¥20」，少了小数位。其它页面正常。":
    "Done, two screenshots attached: mobile checkout prices have no thousands separators (¥1299.00); order details shows the discount as “- ¥20”, missing decimals. Other pages look fine.",
  "移动端结算页.png": "mobile-checkout.png",
  "走查清单.csv": "walkthrough.csv",
  "限流回归测试.md": "rate-limit-regression-tests.md",
  "订单详情页.png": "order-details.png",
  "，等 review。": ", awaiting review.",
  "结算页和订单详情页的金额对不上，帮我查一下两边的舍入。":
    "checkout and order details show different totals — can you check the rounding on both?",
  "结算页舍入口径用哪一种？两个页面不一致：结算页用 toFixed(2)，有浮点误差；订单详情页先换算成分再四舍五入。我已在 worktree feat/codex-price-rounding 写好复现测试。":
    "Which rounding rule should checkout use? The two pages differ: checkout uses toFixed(2) and has floating-point errors; order details converts to cents first, then rounds half up. I've written a repro test in worktree feat/codex-price-rounding.",
  "结算页舍入口径用哪一种？两个页面不一致：结算页用 toFixed(2)，有浮点误差；订单详情页先换算成分再四舍五入。我已在 worktree ":
    "Which rounding rule should checkout use? The two pages differ: checkout uses toFixed(2) and has floating-point errors; order details converts to cents first, then rounds half up. I've written a repro test in worktree ",
  " 写好复现测试。": ".",
  "写好复现测试。": ".",
  结算页舍入口径用哪一种: "Which rounding rule should checkout use",
  "？": "?",
  "统一按分四舍五入（与订单服务一致）":
    "Round half up in cents everywhere (matches the order service)",
  "统一用银行家舍入（四舍六入五成双）": "Use banker's rounding everywhere (round half to even)",
  "前端不舍入，直接显示后端金额": "No rounding on the frontend; show backend amounts as is",
  // 左侧「需要你处理」把提问和选项拼成一行、按字数截断，第一个选项只剩开头一个字
  "A. 统": "A. Round",
  // 「进展」摘要去掉了句号，和消息里的完整句子分开匹配。
  "等荣顶定舍入口径的时候，先帮我看下移动端结算页的金额格式：千分位和货币符号跟 PC 端对齐":
    "match mobile checkout prices to desktop",
  "订单详情页的优惠改成「-¥20.00」的写法，和结算页用同一个 formatPrice":
    "show discounts as “-¥20.00” in order details",
  "等荣顶定舍入口径的时候，先帮我看下移动端结算页的金额格式：千分位和货币符号跟 PC 端对齐。":
    "while Rong decides on rounding, look at the mobile checkout price format: match desktop's thousands separators and currency symbol.",
  先找两端格式化金额的地方: "Find where both sides format prices",
  "先看移动端结算页现在怎么格式化金额，再和 PC 端对齐。":
    "First check how mobile checkout formats prices now, then match desktop.",
  "PC 端用 Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' })；移动端手拼「¥」+ toFixed(2)，没有千分位。改成共用 formatPrice。":
    "Desktop uses Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }); mobile hand-builds “¥” + toFixed(2) with no separators. Switching both to the shared formatPrice.",
  "把结算页金额的显示规则整理成一页规范，前端和设计都按它来。":
    "write up the checkout price display rules as a one-page guideline for frontend and design.",
  "整理好了，见附件：金额统一按分存、显示时才格式化；千分位和货币符号用 Intl.NumberFormat，负数和优惠的写法也列了。有出入的地方在最后一节。":
    "Done, see the attachment: store amounts in cents and format only for display; use Intl.NumberFormat for separators and currency, with negative and discount formats listed. Mismatches are in the last section.",
  "运费为 0 的写法也补一行，结算页底部常见。":
    "add a row for zero shipping too, it shows up at the bottom of checkout.",
  "补上了：运费为 0 时也写「¥0.00」，不写「包邮」；例子加在「显示」那张表里。":
    "Added: zero shipping is also “¥0.00”, never “Free shipping”; the example is in the Display table.",
  "重启预发环境的订单队列 worker，确认积压清空后告诉我。":
    "restart the order queue worker on staging and tell me once the backlog is cleared.",

  // 演示仓库的提交
  "test: 复现结算页舍入误差": "test: reproduce checkout rounding error",
  "chore: 初始化项目": "chore: initialize project",
  "feat(checkout): 结算接口按 v2 字段返回金额（单位：分）":
    "feat(checkout): checkout API returns v2 amount fields (in cents)",
  "ci: 预发部署前先跑订单服务冒烟测试": "ci: run order service smoke tests before staging deploys",
  "docs: 补充结算流程和错误码说明": "docs: document the checkout flow and error codes",

  // #web：claude-2 改订单详情页的优惠（一直在跑）
  "订单详情页的优惠改成「-¥20.00」的写法，和结算页用同一个 formatPrice。":
    "write order-details discounts as “-¥20.00”, using the same formatPrice as checkout.",
  "优惠行手拼了「- ¥」和整数，改成 formatPrice(-discount)。":
    "The discount row hand-builds “- ¥” plus a whole number; switching to formatPrice(-discount).",

  // #web 子会话（侧栏折叠树与子会话摘要）
  移动端金额走查: "Mobile price audit",
  优惠券边界核对: "Coupon edge cases",
  "优惠券叠加满减时，如果单品均摊有 1 分尾差，最后一件会不会变成负数？":
    "when stacking coupons, could the 1-cent remainder on the last item push its price negative?",
  "查过 applyCoupon 了：尾差先记到最后一件，再过一层 Math.max(0, ...) 兜底，单品和合计都不会变负；已顺手补了 2 条边界用例。":
    "Checked applyCoupon: the remainder goes on the last item before Math.max(0, ...) clamps it, so neither item nor total goes negative. Added 2 edge-case tests.",
  "对照金额显示规范，再巡检一遍移动端结算页和优惠明细组件。":
    "audit mobile checkout and discount breakdown components against the price display guidelines.",
  "对照金额显示规范，再巡检一遍移动端结算页和优惠明细组件":
    "audit mobile checkout and discount breakdown components",
  "正在核对移动端结算页与优惠明细的千分位和负号位置。":
    "Checking thousands separators and minus-sign placement on mobile checkout and discounts.",

  // 绑了飞书群的房间（群名、群里的人、群里的机器人和消息）
  结算改版项目群: "Checkout revamp",
  林晓: "Lin",
  王磊: "Wang",
  赵一: "Zhao",
  孙悦: "Sun",
  日报助手: "Daily Digest",
  "设计稿 v3 评审过了，明天开始切图": "Design v3 passed review, building it from tomorrow",
  "接口 v2 的字段我今晚定稿": "I'll finalize the API v2 fields tonight",
  优惠券那一栏的新稿放群公告了: "The new coupon section design is in the group notice",
  "好，我按新稿补用例": "OK, I'll add test cases for it",
  "订单详情页的优惠前端定了吗？现在显示成「- ¥20」":
    "has the frontend settled the discount format on order details? It shows “- ¥20” now",
  "定了：统一按分存，显示时才格式化，负号放在 ¥ 前面。规范我让 claude 整理好发群里。":
    "Settled: store cents, format only for display, minus before the ¥. claude will post a spec.",
  "【结算改版日报】联调环境已就绪，接口 v2 字段已定稿；待确认：订单详情页优惠的显示格式。":
    "[Checkout daily] Test env ready, API v2 fields final. Still open: order details discount format.",
  "早，站会改到 10 点半": "Morning, stand-up moved to 10:30",
  测试环境的数据刷好了: "Test environment data is refreshed",
  "接口文档更新了，链接在群公告": "API docs updated, link in the group notice",
  "结算接口 v2 里的 discount 是按分还是按元？结算页和订单详情页的写法不一样":
    "is discount in checkout API v2 in cents or yuan? Checkout and order details disagree",
  "按分。": "Cents. ",
  " 的 discount、total 都是整数分，前端只在显示时用 formatPrice 格式化。订单详情页的「- ¥20」是手拼的，改法写在金额显示规范里，已经交给 claude-2 在改。":
    " stores discount and total as integer cents; the frontend formats them with formatPrice only for display. The “- ¥20” on order details is hand-built; the fix is in the price display guidelines and claude-2 is on it.",
  那测试用例也按分写: "Then the test cases use cents too",
  "接口文档里写的「元」我来改": "I'll fix the “yuan” in the API docs",

  // 另外三个飞书群房间
  客服反馈群: "Support feedback",
  运营日报群: "Ops daily",
  供应商对接群: "Vendor sync",
  刘佳: "Liu",
  何静: "He",
  吴桐: "Wu",
  郑凯: "Zheng",
  高远: "Gao",
  数据播报: "Data Digest",
  今天问优惠券的特别多: "Lots of coupon questions today",
  我先记一下都问了什么: "I'll note down what people ask",
  把今天问得最多的优惠券问题整理成三条常见问题:
    "turn today's most common coupon questions into three FAQs",
  "整理好了：叠加顺序、过期券、退款退券各一条，草稿放在群公告里。":
    "Done: one each on stacking order, expired coupons and refunds. Draft is in the group notice.",
  "【运营日报】昨日下单 1,284 笔，转化率 3.6%，优惠券核销 412 张。":
    "[Ops daily] Yesterday: 1,284 orders, 3.6% conversion, 412 coupons redeemed.",
  转化率比上周高了: "Conversion is up on last week",
  新包装的样品周三寄到: "New packaging samples arrive Wednesday",
  "收到，到了我拍照发群里": "Got it, I'll post photos when they arrive",
  报价单发你邮箱了: "the quote is in your inbox",

  // 3D 房间演示场景（demo-3d-server.mjs）
  前端视觉与交互方案: "Frontend visuals and interaction",
  核心实现与自动化测试: "Core implementation and automated tests",
  需求梳理与文档编写: "Requirements and documentation",
  发布检查与性能验证: "Release checks and performance",
  多端适配与无障碍检查: "Responsive and accessibility checks",
  接口联调与脚本工具: "API integration and tooling",
  文案润色与多语言校对: "Copyediting and localization",
  组件重构与样式对齐: "Component refactors and styling",
  数据查询与边界分析: "Data queries and edge cases",
  "这版官网和 3D 工作室上线前，一起对一下首屏动效和昼夜配色。":
    "let's align on the hero motion and day/night lighting before launching the refreshed docs site and 3D room.",
  "这版官网和 3D 工作室上线前，一起对一下首屏动效和昼夜配色":
    "Align on hero motion and day/night lighting before launch",
  "首屏和昼夜资源的自动化校验全部通过，浅深主题切换零闪烁。":
    "Hero and day/night asset verification passed with zero flicker across themes.",
  "首屏和昼夜资源的自动化校验全部通过，浅深主题切换零闪烁":
    "Hero and day/night asset checks passed with zero flicker",
  "建议把 3D 房间昼夜切换放到首屏下面第一屏，视觉过渡最自然。":
    "Put the 3D room day/night showcase right below the hero statement for the cleanest transition.",
  "建议把 3D 房间昼夜切换放到首屏下面第一屏，视觉过渡最自然":
    "Put the 3D room day/night showcase right below the hero statement",
  "同步复核一下移动端窄屏布局、语音输入引导和发布说明。":
    "review the mobile layout, voice input guide, and release notes in parallel.",
  "同步复核一下移动端窄屏布局、语音输入引导和发布说明":
    "Review mobile layout, voice guide, and release notes",
  "390px 与 320px 窄屏均无横向溢出，准备输出最终预览图。":
    "390px and 320px viewports have zero horizontal overflow; ready to export previews.",
  "390px 与 320px 窄屏均无横向溢出，准备输出最终预览图":
    "390px and 320px viewports have zero overflow; ready for previews",
  "核对一下文档站所有站内锚点和构建检查脚本。":
    "verify every internal anchor and build check across the docs site.",
  核对一下文档站所有站内锚点和构建检查脚本: "Verify all internal anchors and docs build checks",
  "润色中英文对照指南里的术语和按键说明。":
    "polish terminology and shortcut labels across the bilingual guides.",
  润色中英文对照指南里的术语和按键说明: "Polish terminology and shortcuts across bilingual guides",
  "检查昼夜切换卡片在浅色主题下的对比度。":
    "check contrast on the day/night toggle cards in light mode.",
  检查昼夜切换卡片在浅色主题下的对比度: "Check day/night card contrast in light mode",
  "排查一下离线额度统计和连接器边界说明。":
    "double-check offline quota persistence and connector boundaries.",
  排查一下离线额度统计和连接器边界说明:
    "Double-check offline quota persistence and connector limits",
};

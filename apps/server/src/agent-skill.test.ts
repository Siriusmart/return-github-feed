import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { AGENT_INSTRUCTIONS } from "./agent-instructions.js";
import { renderSkill, SKILL_RULES_BEGIN, SKILL_RULES_END, skillRules } from "./agent-skill.js";

const skillFile = new URL("../../../skills/superhive/SKILL.md", import.meta.url);

describe("skills/superhive/SKILL.md", () => {
  it("房间规则一节和 /agent.md 同源，改了 agent-instructions.ts 要同步", () => {
    const skill = readFileSync(skillFile, "utf8");
    expect(
      renderSkill(skill),
      "SKILL.md 的房间规则和 agent-instructions.ts 不一致：运行 pnpm --filter @superhive/server skill:sync",
    ).toBe(skill);
  });

  it("带技能清单需要的 frontmatter", () => {
    const skill = readFileSync(skillFile, "utf8");
    expect(skill.startsWith("---\nname: superhive\ndescription: ")).toBe(true);
  });

  it("只替换标记之间的内容", () => {
    const rendered = renderSkill(`前言\n${SKILL_RULES_BEGIN}\n旧规则\n${SKILL_RULES_END}\n后记\n`);
    expect(rendered).toBe(
      `前言\n${SKILL_RULES_BEGIN}\n\n${skillRules()}\n\n${SKILL_RULES_END}\n后记\n`,
    );
    expect(skillRules()).not.toContain("# SuperHive Agent Instructions");
    expect(AGENT_INSTRUCTIONS).toContain(skillRules().split("\n")[0]!);
    expect(() => renderSkill("没有标记")).toThrow();
  });

  it("该找人时立刻提问、长任务开工先报进度写在规则里", () => {
    const rule = skillRules()
      .split("\n")
      .find((line) => line.startsWith("18. "));
    expect(rule).toContain("提问前先核对本会话最新消息、排队补充和同一任务的原问答");
    expect(rule).toContain("自行排查");
    expect(rule).toContain("不自行加「仅限一次」");
    expect(rule).toContain("授权撤销或失效后不得沿用");
    expect(rule).toContain("新增账号权限、扩大对外操作范围");
    expect(rule).toContain("必须立刻用 hive_ask_human 找人");
    expect(rule).toContain("asked=false 表示未发出提问");
    expect(AGENT_INSTRUCTIONS).toContain("开工先用 hive_message_send 加 progress=true 发一条进度");
    // 提过的问题不用回答了马上收回，免得人再点一次又执行一遍（rd #10647）
    expect(AGENT_INSTRUCTIONS).toContain("马上用 hive_question_withdraw 收回并写明原因");
  });

  it("调研有具体实施建议时，由汇总方问一次是否启动，普通咨询和已有决定不追问", () => {
    const rule = skillRules()
      .split("\n")
      .find((line) => line.includes("是否启动新工作"));
    expect(rule).toContain("负责向人汇总");
    expect(rule).toContain("hive_ask_human 传 afterReply=true");
    expect(rule).toContain("先发正文，再发提问卡");
    expect(rule).toContain("遇阻仍立即提问");
    expect(rule).toContain("先核对最新消息");
    expect(rule).toContain("只问一次");
    expect(rule).toContain("最先被点名的在线 Agent");
    expect(rule).toContain("普通咨询");
    expect(rule).toContain("只要分析");
    expect(rule).toContain("已授权");
    expect(rule).toContain("只记待办");
    expect(rule).toContain("sourceMessageId");
    expect(rule).toContain("暂不做");
  });

  it("回复人、写界面文案时给界面上的做法，不让用网页或客户端的人去终端敲命令", () => {
    // rd #640：侧栏的 Agent 让它离线界面上就有，回复里却让人去终端执行 hive leave
    expect(AGENT_INSTRUCTIONS).toContain("24. 回复人、写界面文案时，告诉人在界面上怎么做");
    expect(AGENT_INSTRUCTIONS).toContain("不要让在用网页或客户端的人去终端敲命令");
  });

  it("房间规则区分用户要的附件和内部验证材料，保留按需交付压缩包", () => {
    const rule = skillRules()
      .split("\n")
      .find((line) => line.includes("<hive-attachments>"));
    expect(rule).toContain("默认只附用户需要的成果和必要的界面截图");
    expect(rule).toContain("不主动发送内部验证包、测试 JSON 或日志");
    expect(rule).toContain("超限也不自行拆包补发");
    expect(rule).toContain("用户明确要求或压缩包本身就是交付物时");
    expect(rule).toContain("发送 ZIP、源码包");
    expect(rule).toContain("只读权限的 Agent 不能发布文件");
  });

  it("代码改动交给谁 review 写清楚：人直接派的交房间主 Agent，不能只写「等 review」", () => {
    // 人直接派的活没有上游委派方，只写「等 review」就一直没人接（rd #12151）
    expect(AGENT_INSTRUCTIONS).toContain("合入交 review 方，不能只在回复里写「等 review」");
    expect(AGENT_INSTRUCTIONS).toContain(
      "别的 Agent 用 hive_invoke 派给你的，本轮结束自动回执给它，由它 review",
    );
    expect(AGENT_INSTRUCTIONS).toContain("人直接派给你的，用 hive_invoke 交给房间主 Agent");
    expect(AGENT_INSTRUCTIONS).toContain(
      "你就是主 Agent 或房间没设主 Agent 时，交给另一个在线、不忙的 Agent，实在没人就在回复里 @ 人说明需要谁 review",
    );
    expect(AGENT_INSTRUCTIONS).toContain("派活时指定了 review 方的交给指定的");
  });
});

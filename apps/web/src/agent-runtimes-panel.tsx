import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ProfilesSection } from "./runtime-profiles";
import { isGoogleAgent, type AgentCliTool } from "@superhive/protocol";
import { t } from "./i18n";
import type { AgentCliWithAgents, LocalAgentsState } from "./local-agents";
import { AgentClisGroup, CliSummary } from "./agent-clis";
import { RuntimeConfigPanel, type RuntimeConfigSection } from "./runtime-config-panel";
import { hasRuntimeConfig, isBuiltinRuntime } from "./runtime-credentials";
import { Button } from "./button";
import { Icon } from "./app-icons";

/**
 * 设置里的「Agent 运行时」：管理这台电脑上各 Agent CLI 的设置，只给本机房主（调用方按 local.mode 判断）。
 * 由多个独立区块组成，每块自己取数据、自己报错；要加新区块，往 blocks 里加一项即可。
 * 点某个 CLI 的「配置」进它的配置详情（占满右边整块，带返回）；列表留在后面不卸载，
 * 返回时检测结果、进行中的安装和滚动位置都还在。
 */

type Focus = {
  tool: AgentCliTool | undefined;
  /** 从配置详情回来一次加一：卡片上「还没配好」这类状态重新读 */
  revision: number;
  openConfig: (info: AgentCliWithAgents, section?: RuntimeConfigSection) => void;
};

type RuntimeBlock = {
  id: string;
  render: (local: LocalAgentsState, focus: Focus, openHub?: () => void) => ReactNode;
};

const blocks: RuntimeBlock[] = [
  {
    id: "hub",
    // MCP 与技能有自己的大面板，这里只留入口
    render: (_local, _focus, openHub) =>
      openHub && (
        <div className="agent-runtime-hub">
          <div>
            <h4>{t("MCP 与技能")}</h4>
            <p>{t("给各 CLI 装 MCP、管理技能，在单独的大面板里做。")}</p>
          </div>
          <Button variant="primary" onClick={openHub}>
            {t("打开 MCP 与技能管理")}
          </Button>
        </div>
      ),
  },
  {
    id: "clis",
    render: (local, focus) => (
      <AgentClisGroup
        api={local}
        focusTool={focus.tool}
        revision={focus.revision}
        onOpenConfig={focus.openConfig}
      />
    ),
  },
];

type Detail = { info: AgentCliWithAgents; section?: RuntimeConfigSection; key: number };

/** focusTool：从别处（例如接入 Agent 弹窗）跳过来时，直接进这个 CLI 的配置（不能配置的就滚到并突出它） */
export function AgentRuntimesPanel({
  local,
  focusTool,
  openHub,
}: {
  local: LocalAgentsState;
  focusTool?: AgentCliTool | undefined;
  /** 打开「MCP 与技能」大面板 */
  openHub?: () => void;
}) {
  const [detail, setDetail] = useState<Detail>();
  const [revision, setRevision] = useState(0);
  const sectionRef = useRef<HTMLElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  /** 进详情前列表滚到哪了：返回时回到原处，焦点回到那张卡片的「配置」 */
  const listScroll = useRef(0);
  const returnTo = useRef<AgentCliTool>(undefined);
  const scroller = () =>
    sectionRef.current?.closest<HTMLElement>(".settings-dialog-content") ?? undefined;

  const openConfig = (info: AgentCliWithAgents, section?: RuntimeConfigSection) => {
    if (!hasRuntimeConfig(info.tool)) return;
    listScroll.current = scroller()?.scrollTop ?? 0;
    setDetail((current) => ({
      info,
      ...(section ? { section } : {}),
      key: (current?.key ?? 0) + 1,
    }));
  };
  const back = () => {
    returnTo.current = detail?.info.tool;
    setDetail(undefined);
    setRevision((count) => count + 1);
  };

  const detailKey = detail?.key;
  useLayoutEffect(() => {
    const box = scroller();
    if (detailKey !== undefined) {
      if (box) box.scrollTop = 0;
      backRef.current?.focus({ preventScroll: true });
      return;
    }
    const tool = returnTo.current;
    if (!tool) return;
    returnTo.current = undefined;
    if (box) box.scrollTop = listScroll.current;
    document
      .querySelector<HTMLButtonElement>(`#agent-cli-${tool} .agent-cli-configure`)
      ?.focus({ preventScroll: true });
  }, [detailKey]);

  const focus: Focus = { tool: focusTool, revision, openConfig };
  return (
    <section
      ref={sectionRef}
      id="settings-panel-runtimes"
      role="tabpanel"
      aria-label={t("Agent 运行时")}
    >
      {/* 列表不卸载：进行中的安装接着轮询，返回时不用重新检测 */}
      <div hidden={detail !== undefined}>
        <div className="settings-panel-heading">
          <h3>{t("Agent 运行时")}</h3>
          <p>
            {t(
              "管理这台电脑上的 CLI 和接入配置。Claude Code、agy 和 Gemini CLI 支持按成员选择配置。",
            )}
          </p>
        </div>
        <div className="agent-runtime-blocks">
          {blocks.map((block) => (
            <div key={block.id} className="agent-runtime-block">
              {block.render(local, focus, openHub)}
            </div>
          ))}
        </div>
      </div>
      {detail && hasRuntimeConfig(detail.info.tool) && (
        <div className="runtime-detail" key={detail.key}>
          <Button
            ref={backRef}
            size="sm"
            variant="ghost"
            className="runtime-detail-back"
            onClick={back}
          >
            <Icon name="arrow-left" size={16} />
            {t("Agent 运行时")}
          </Button>
          <header className="runtime-detail-head">
            <div className="runtime-detail-title">
              <h3>{detail.info.name}</h3>
              <CliSummary info={detail.info} />
            </div>
            <p className="runtime-detail-scope">
              {isGoogleAgent(detail.info.tool)
                ? t("API 配置只供 Hive 成员选择。Google 登录由本机共享。")
                : isBuiltinRuntime(detail.info.tool)
                  ? t("只给 Hive 内置的 Bee 用，配置在 {0}，和终端里的 CLI 无关。", {
                      0: "~/.superhive/bee",
                    })
                  : detail.info.tool === "claude"
                    ? t(
                        "Hive 默认配置只影响跟随默认的 Agent。「用于终端」会修改本机 Claude Code 配置。",
                      )
                    : t(
                        "改的是这台电脑上 {0} 的全局配置，终端里的 {0} 和用它的所有 Agent 一起变；写入前原文件都会先备份。",
                        { 0: detail.info.name },
                      )}
            </p>
          </header>
          {isGoogleAgent(detail.info.tool) ? (
            <ProfilesSection
              key={detail.info.tool}
              api={local}
              provider={detail.info.tool}
              label={detail.info.name}
            />
          ) : (
            <RuntimeConfigPanel
              api={local}
              provider={detail.info.tool}
              {...(detail.section ? { initialSection: detail.section } : {})}
            />
          )}
        </div>
      )}
    </section>
  );
}

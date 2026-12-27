import { createContext, useContext } from "react";
import type { AgentCliTool, Invocation, LocalAgent } from "@superhive/protocol";
import type { FeedbackTarget } from "./feedback";
import type { LocalAgentsState } from "./local-agents";

/**
 * 出问题的地方（调用详情、Agent 设置）要用的处理入口：反馈、网络代理、运行时设置、Agent 日志、换模型重试、
 * CLI 一键升级。由 App 提供；没有的项（访客、远程页面）不出对应按钮。
 */
export type DiagnosticsActions = {
  /** 打开反馈弹窗并预填 */
  report?: (target: FeedbackTarget) => void;
  openProxySettings?: () => void;
  /** 设置「Agent 运行时」里这个 CLI 的配置（登录、API key、升级） */
  openRuntimeSettings?: (tool: AgentCliTool) => void;
  /** 本机 Agent 的设置，日志展开 */
  openAgentLogs?: (agentName: string) => void;
  retryWithModel?: (invocation: Invocation) => void;
  /** 房主核对托管成员身份后可查看诊断；登录恢复另限本机。 */
  managedAgentFor?: (invocation: Invocation) => LocalAgent | undefined;
  /** 本机房主：CLI 一键安装、升级 */
  local?: LocalAgentsState;
};

export const DiagnosticsContext = createContext<DiagnosticsActions>({});

export function useDiagnosticsActions(): DiagnosticsActions {
  return useContext(DiagnosticsContext);
}

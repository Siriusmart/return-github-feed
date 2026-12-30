import { supportsReadOnlyAccess } from "@superhive/protocol";
import { t } from "./i18n";
import { agentAccessOptions, type AgentAccessMode } from "./agent-setup";
import { noSandboxNote, workspaceLacksSandbox } from "./member-sandbox";
import { moveRadioSelection } from "./ui-utils";
import { Pressable } from "./pressable";

/**
 * 只读 / 工作区 / 完全访问三档单选：复制命令和 Agent 设置里共用，
 * 文案、顺序、「推荐」都来自 agentAccessOptions，两处保持一致
 */
export function AccessSelector({
  value,
  onChange,
  provider,
  hostPlatform,
  labelledBy,
  disabled = false,
  className,
}: {
  value: AgentAccessMode | undefined;
  onChange: (access: AgentAccessMode) => void;
  provider: string;
  /** Agent 跑在 Server 所在电脑上，按它的平台说明（不看浏览器平台） */
  hostPlatform: string | undefined;
  labelledBy: string;
  disabled?: boolean;
  className?: string;
}) {
  const writableOnly = !supportsReadOnlyAccess(provider);
  const options = writableOnly
    ? agentAccessOptions.filter((item) => item.id !== "read-only")
    : agentAccessOptions;
  const focusIndex = Math.max(
    0,
    options.findIndex((item) => item.id === value),
  );
  return (
    <div
      className={className ? `access-selector ${className}` : "access-selector"}
      role="radiogroup"
      aria-labelledby={labelledBy}
      aria-disabled={disabled || undefined}
      onKeyDown={(event) => {
        if (disabled) return;
        moveRadioSelection(event, focusIndex, (index) => onChange(options[index]!.id));
      }}
    >
      {options.map((option, index) => (
        <Pressable
          role="radio"
          aria-checked={value === option.id}
          tabIndex={index === focusIndex ? 0 : -1}
          className={`${option.id} ${value === option.id ? "active" : ""}`}
          disabled={disabled}
          // 只选中，不自动跳步、不自动保存
          onClick={() => onChange(option.id)}
          key={option.id}
        >
          <span className="access-indicator" aria-hidden="true">
            <i />
          </span>
          <strong>{option.label}</strong>
          <small>{accessDescription(option, writableOnly)}</small>
          {workspaceLacksSandbox(provider, option.id, hostPlatform) && (
            <small className="access-platform-note">{noSandboxNote()}</small>
          )}
        </Pressable>
      ))}
    </div>
  );
}

export function accessDescription(
  option: (typeof agentAccessOptions)[number],
  writableOnly: boolean,
) {
  if (writableOnly && option.id === "workspace")
    return t("可直接编辑工作区，终端命令不受工作目录限制。运行时也可能允许写入临时目录。");
  if (writableOnly && option.id === "full") return t("可使用当前系统账号的全部权限。");
  return option.description;
}

/** 复制命令与本机启动都需要说明运行时自身的权限边界。 */
export function RuntimeAccessNote({
  provider,
  access,
}: {
  provider: string;
  access: AgentAccessMode | undefined;
}) {
  return (
    <>
      {provider === "openclaw" && (
        <p className="openclaw-access-note">
          {t("OpenClaw 的实际权限还需在其 Agent / Gateway 中设置；Hive 不会自动改写全局策略。")}
        </p>
      )}
      {provider === "bee" && access === "workspace" && (
        <p className="openclaw-access-note">
          {t(
            "内置的 Bee 在工作区档只让 edit/write 改工作目录里的文件（越界的先问你），bash 命令不受目录限制；需要命令也隔离时请选择 Codex 或 Claude Code。",
          )}
        </p>
      )}
      {provider === "picli" && access === "workspace" && (
        <p className="openclaw-access-note">
          {t(
            "你自己装的 pi 在工作区档只让 edit/write 改工作目录里的文件（越界的先问你），bash 命令不受目录限制；你装的扩展和 MCP 工具照常能用。需要命令也隔离时请选择 Codex 或 Claude Code。",
          )}
        </p>
      )}
      {provider === "omp" && access === "workspace" && (
        <p className="openclaw-access-note">
          {t(
            "omp 不会把文件写入限制在当前目录内；需要目录隔离时请选择 OpenCode、Codex 或 Claude Code。",
          )}
        </p>
      )}
    </>
  );
}

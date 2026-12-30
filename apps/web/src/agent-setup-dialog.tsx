import {
  supportsReadOnlyAccess,
  type RoomSummary,
  type MetaResponse,
  type RemovedLocalAgent,
} from "@superhive/protocol";
import { t } from "./i18n";
import { Icon } from "./app-icons";
import { DocsLink } from "./docs-link";
import {
  agentSetupSteps,
  agentCommandFor,
  agentProviderLabel,
  selectableAgentProviders,
  AgentSetupStep,
  type AgentAccessMode,
} from "./agent-setup";
import { AgentIdentityField } from "./agent-identity";
import { agentNameFor, agentNameProblem, type SelectableAgentProvider } from "./agent-name";
import type { LaunchMemory } from "./local-launch";
import { RuntimeLogo } from "./provider-logos";
import { LocalLaunch, providerInfo, type LocalAgentsState } from "./local-agents";
import { ProviderChoices, providerSelectable } from "./agent-setup-providers";
import { apiKeyBillingNote } from "./agent-clis";
import { hasRuntimeConfig } from "./runtime-credentials";
import { LanShareNote } from "./host-settings";
import {
  useCallback,
  useEffect,
  useState,
  useRef,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import { Tooltip } from "./tooltip";
import { Button, IconButton } from "./button";
import { Input } from "./input";
import { SELECT_FILTER_THRESHOLD } from "./select";
import { AccessSelector, RuntimeAccessNote } from "./access-selector";
import { ShareAddressSelect, useShareAddress, withServerUrl } from "./share-address";
import { BeeCard, BeeCardShell } from "./bee-card";
import { Pressable } from "./pressable";
import { Popover } from "./popover";
import { returnFocus } from "./focus-return";

/** 第 1 步选中的第三方 CLI 要先登录（或配好 key）的说明；不用的返回 undefined */
function cliLoginNote(provider: SelectableAgentProvider, local: boolean): string | undefined {
  switch (provider) {
    case "grok":
      return t(
        "Grok Build 要先登录：在这台电脑的终端运行一次 grok login。用 xAI API key 的，在启动 Hive 的环境里设好 XAI_API_KEY。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "qoder":
      return t(
        "Qoder 要先登录：在这台电脑的终端运行一次 qodercli login，用 qoder.com 账号登录；也可以在启动 Hive 的环境里设 QODER_PERSONAL_ACCESS_TOKEN。自带的模型 key（BYOK）也要先登录账号才能加。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "qodercn":
      return t(
        "Qoder 国内版要先登录：在这台电脑的终端运行一次 qoderclicn login，用 qoder.cn 账号登录；也可以在启动 Hive 的环境里设 QODERCN_PERSONAL_ACCESS_TOKEN。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "kimi":
      return t(
        "Kimi Code 要先登录：在这台电脑的终端运行一次 kimi login（国内账号加 --region mainland-cn）。不想登录的，在 ~/.kimi-code/config.toml 里配上自己的服务商和 API key（如智谱、DeepSeek）也能用。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "dsh":
      return t(
        "DeepSeek Harness 不用登录，要有模型的 API key：在终端运行一次 dsh web，在「模型」页填好 DeepSeek 的 key，或在启动 Hive 的环境里设 DEEPSEEK_API_KEY；别家服务商要写进 ~/.dsh/profiles/acp/cordis.patch.yml。Hive 拉起的 dsh 不上传会话日志、不发遥测。",
      );
    case "qwen":
      return t(
        "Qwen Code 要配好模型：在这台电脑的终端运行一次 qwen，输入 /auth 选一个服务商并填好 API key（阿里云百炼、ModelScope、OpenRouter 或任意 OpenAI 兼容接口都行，Qwen OAuth 的免费额度已停）；也可以在启动 Hive 的环境里设 OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL。没配好时它会在房间里说明原因，不会卡住。",
      );
    case "codebuddy":
      return t(
        "CodeBuddy 要先登录：在这台电脑的终端运行一次 codebuddy，输入 /login 登录 CodeBuddy 账号（国内版用微信，国际版用 Google 或 GitHub）；也可以在启动 Hive 的环境里设 CODEBUDDY_API_KEY。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "mcode":
      return t(
        "运行 mcode login 登录 MiniMax Code，或使用已配置的自定义模型。如果看到 NODE_MODULE_VERSION 错误，请确认登录终端里运行 mcode 的 Node.js 版本与安装时一致。",
      );
    case "hermes":
      return t(
        "先运行 hermes setup 配置模型，再运行 hermes acp --check 检查 ACP 依赖。Hermes 通过 Gateway 运行，支持工作区和完全访问。",
      );
    case "kiro":
      return t(
        "Kiro CLI 要先登录：在这台电脑的终端运行一次 kiro-cli login（Builder ID、Google 或 GitHub 都行）；也可以在启动 Hive 的环境里设 KIRO_API_KEY。没登录时它会在房间里说明原因，不会卡住。",
      );
    case "picli":
      return t(
        "这里跑的是你自己装的 pi（终端里的 pi 命令），不是内置的 Bee：模型、key、设置、扩展、skills、AGENTS.md 都用你 ~/.pi 里的，Hive 不改。先在终端运行一次 pi，用 /login 登录或配好 API key、选好模型。Hive 每次启动它时临时挂上房间的工具，不往 ~/.pi 里写东西。",
      );
    case "agy":
    case "gemini":
      return local
        ? t("可沿用 CLI 或当前 Google 登录。要单独使用 API，先点齿轮添加接口，再在下一步选择。")
        : t("在运行 Agent 的电脑上接入时，沿用那台电脑的 CLI 认证。");
    default:
      return undefined;
  }
}

/** 接入 Agent 弹窗：选择运行时，在同一页配置权限并启动或复制命令 */
export function AgentSetupDialog({
  agentAccess,
  agentConnected,
  agentDialogCloseRef,
  agentDialogRef,
  agentProvider,
  agentProviderChosen,
  agentStep,
  agentStepHeadingRef,
  base,
  chooseAgentAccess,
  closeAgentDialog,
  copiedCommand,
  copyCommand,
  copyError,
  goToAgentStep,
  local,
  meta,
  openRuntimeSettings,
  rooms,
  roomId,
  setAgentConnected,
  setAgentProvider,
  setAgentProviderChosen,
  takenAgentNames,
  username,
  lanBlocked,
  rejoin,
}: {
  rejoin?: RemovedLocalAgent & { participantId: string; identity: string };
  agentAccess: AgentAccessMode;
  agentConnected: boolean;
  agentDialogCloseRef: RefObject<HTMLButtonElement | null>;
  agentDialogRef: RefObject<HTMLDivElement | null>;
  agentProvider: SelectableAgentProvider;
  agentProviderChosen: boolean;
  agentStep: AgentSetupStep;
  agentStepHeadingRef: RefObject<HTMLHeadingElement | null>;
  base: string;
  chooseAgentAccess: (access: AgentAccessMode) => void;
  closeAgentDialog: () => void;
  copiedCommand: string | undefined;
  copyCommand: (command: string) => Promise<void>;
  copyError: string | undefined;
  goToAgentStep: (step: AgentSetupStep) => void;
  local: LocalAgentsState;
  meta: MetaResponse | undefined;
  /** returnFocus：回到接入弹窗时把焦点放回去的元素（CSS 选择器），不给就落在「关闭」上 */
  openRuntimeSettings: (
    provider: SelectableAgentProvider | undefined,
    returnFocus?: string,
  ) => void;
  rooms?: RoomSummary[];
  roomId: string;
  setAgentConnected: Dispatch<SetStateAction<boolean>>;
  setAgentProvider: Dispatch<SetStateAction<SelectableAgentProvider>>;
  setAgentProviderChosen: Dispatch<SetStateAction<boolean>>;
  takenAgentNames: Set<string>;
  username: string;
  /** 桌面端关着局域网：命令里的地址是 127.0.0.1，只能在这台电脑上跑，提示去打开 */
  lanBlocked?: { openSettings: () => void } | undefined;
}) {
  const shareAddress = useShareAddress();
  // 名字和身份都留在向导里，返回运行时列表不会丢；换运行时后重新建议。
  const launchMemory = useRef<LaunchMemory | null>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // 成功后启动按钮已经卸载。用户仍在查看连接信息时，不抢弹层的焦点。
    if (agentConnected && document.activeElement === document.body) returnFocus(doneRef.current);
  }, [agentConnected]);
  const [showConnection, setShowConnection] = useState(false);
  const connectionRef = useRef<HTMLButtonElement>(null);
  const [launchBusy, setLaunchBusy] = useState(false);
  // 提交时焦点可能已离开被禁用的按钮，Esc 和遮罩、关闭按钮要遵守同一个状态。
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      if (showConnection) {
        setShowConnection(false);
        returnFocus(connectionRef.current);
      } else if (!launchBusy) closeAgentDialog();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [launchBusy, closeAgentDialog, showConnection]);
  const launchPage = agentStep === 2 && local.enabled;
  const [customName, setCustomName] = useState<string>();
  const [identity, setIdentity] = useState(rejoin?.identity ?? "");
  const name = rejoin?.name ?? customName ?? agentNameFor(username, agentProvider, takenAgentNames);
  const nameProblem = agentNameProblem(name);
  const selectedAgentCommand = !meta
    ? t("加载中…")
    : (nameProblem ??
      withServerUrl(
        agentCommandFor(meta, agentProvider, username, agentAccess, takenAgentNames, {
          name: name.trim(),
          roomId,
          identity,
        }),
        meta.httpUrl,
        shareAddress.selected?.url,
      ));
  const commandCopied = copiedCommand === selectedAgentCommand;
  function changeIdentity(next: string) {
    setIdentity(next);
    setAgentConnected(false);
  }
  // 没装、装了跑不起来、版本太旧的不能选：之前选过、后来发现用不了（或重新接入时运行时已经卸了）也当没选，
  // 「下一步」不可用
  const [filter, setFilter] = useState("");
  const query = filter.trim().toLowerCase();
  const providers = selectableAgentProviders.filter((item) =>
    `${item} ${agentProviderLabel(item)}`.toLowerCase().includes(query),
  );
  const chosen =
    agentProviderChosen &&
    providers.includes(agentProvider) &&
    providerSelectable(local, agentProvider);
  // Claude Code 会按环境里的 API key 计费（不走订阅）：选中它时说一声
  const apiKeyEnv = providerInfo(local, agentProvider)?.apiKeyEnv;
  const loginNote = cliLoginNote(agentProvider, local.enabled === true);
  const billingNote = apiKeyEnv ? apiKeyBillingNote(apiKeyEnv) : undefined;
  // 内置的 Bee 不用装，但要先有服务商、key 和模型：在这台电脑上能就地配的，配齐了才能下一步
  const [beeReady, setBeeReady] = useState(false);
  const beeChosen = chosen && agentProvider === "bee";
  // 默认值和上一个运行时的选择都不能代替用户给当前运行时授权。
  const [accessConfirmed, setAccessConfirmed] = useState(false);
  const accessBlocked =
    !supportsReadOnlyAccess(agentProvider) && (!accessConfirmed || agentAccess === "read-only");
  const beeBlocked = agentStep === 1 && beeChosen && local.enabled === true && !beeReady;
  // Bee 卡片里选的模型：只给这次接入的 Bee 用（空串表示跟着 Bee 的默认模型）
  const [beeModel, setBeeModel] = useState("");
  const chooseProvider = useCallback(
    (provider: SelectableAgentProvider) => {
      if (provider !== agentProvider) {
        launchMemory.current = null;
        setAccessConfirmed(false);
        setCustomName(undefined);
        setIdentity(rejoin?.identity ?? "");
      }
      setAgentProvider(provider);
      setAgentProviderChosen(true);
    },
    [agentProvider, rejoin, setAgentProvider, setAgentProviderChosen],
  );
  const chooseBee = useCallback(() => chooseProvider("bee"), [chooseProvider]);
  // 启动按钮与「下一步」共用底栏位置。
  const [launchSlot, setLaunchSlot] = useState<HTMLElement | null>(null);
  const steps = (
    <ol className="agent-steps" aria-label={t("接入步骤")}>
      {agentSetupSteps.map(({ step, label: baseLabel }) => {
        const label = step === 2 && local.enabled ? t("配置并启动") : baseLabel;
        const state = step === agentStep ? "current" : step < agentStep ? "done" : "upcoming";
        return (
          <li key={step} className={state} aria-current={state === "current" ? "step" : undefined}>
            {state === "done" ? (
              <Pressable
                className="agent-step-back"
                aria-label={t("返回第 {0} 步：{1}", { 0: step, 1: label })}
                disabled={launchBusy}
                onClick={() => {
                  setShowConnection(false);
                  goToAgentStep(step);
                }}
              >
                <span className="agent-step-index" aria-hidden="true">
                  <Icon name="check" size={12} />
                </span>
                <span>{label}</span>
              </Pressable>
            ) : (
              <span>
                <span className="agent-step-index" aria-hidden="true">
                  {step}
                </span>
                <span>{label}</span>
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );

  return (
    <div className="agent-dialog-layer">
      <Pressable
        className="agent-dialog-scrim"
        aria-label={t("关闭 Agent 接入弹窗")}
        disabled={launchBusy}
        onClick={closeAgentDialog}
      />
      <div
        ref={agentDialogRef}
        className={launchPage ? "agent-dialog agent-launch-dialog" : "agent-dialog"}
        role="dialog"
        aria-modal="true"
        aria-busy={launchBusy}
        aria-labelledby="agent-dialog-title"
        {...(rejoin ? { "aria-describedby": "agent-dialog-description" } : {})}
      >
        <header className="agent-dialog-header">
          <div className={launchPage ? "launch-title" : undefined}>
            {launchPage && <RuntimeLogo provider={agentProvider} />}
            <h2 id="agent-dialog-title">
              {rejoin
                ? t("重新接入 {0}", { 0: rejoin.name })
                : launchPage
                  ? agentProviderLabel(agentProvider)
                  : t("把 Agent 接入 Hive")}
            </h2>
            {launchPage && (
              <h3 id="agent-step-title" ref={agentStepHeadingRef} tabIndex={-1}>
                {local.mode === "device"
                  ? t("在 {0} 上启动", { 0: local.hostLabel ?? t("Server 所在电脑") })
                  : t("在本机启动")}
              </h3>
            )}
            {rejoin && !launchPage && (
              <p id="agent-dialog-description">
                {t("重新确认运行时、权限和工作目录，然后用原名字接入。")}
              </p>
            )}
          </div>
          {launchPage && steps}
          <IconButton
            ref={agentDialogCloseRef}
            className="dialog-close"
            label={t("关闭")}
            disabled={launchBusy}
            tooltip={launchBusy ? t("启动中，完成后可关闭。") : t("关闭")}
            onClick={closeAgentDialog}
          >
            <Icon name="close" />
          </IconButton>
        </header>
        {rejoin && (
          <p id={launchPage ? "agent-dialog-description" : undefined} className="agent-rejoin-note">
            {t("使用原名称重新接入，保留成员身份、历史消息和白板署名。请重新确认权限和工作目录。")}
          </p>
        )}

        {!launchPage && steps}

        <div className={"agent-dialog-body" + (launchPage ? " launch-step" : "")}>
          {!launchPage && (
            <div className="agent-step-heading">
              <div className="agent-step-title">
                <h3 id="agent-step-title" ref={agentStepHeadingRef} tabIndex={-1}>
                  {agentStep === 1 ? t("选择要接入的 Agent") : t("复制命令，到终端运行")}
                </h3>
                {agentStep === 1 && selectableAgentProviders.length > SELECT_FILTER_THRESHOLD && (
                  <Input
                    className="provider-filter"
                    type="search"
                    size="sm"
                    prefix={<Icon name="search" size={14} />}
                    aria-label={t("过滤 Agent")}
                    placeholder={t("过滤 Agent")}
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    onClear={() => setFilter("")}
                  />
                )}
                {agentStep === 1 && <DocsLink to="agentSetup">{t("接入指南")}</DocsLink>}
                {agentStep === 2 && !local.enabled && (
                  <DocsLink to="permissions">{t("权限说明")}</DocsLink>
                )}
              </div>
              {agentStep === 2 && !local.enabled && (
                <p>{t("只在 Agent 所在的电脑上生效，Hive Server 只转发消息。")}</p>
              )}
            </div>
          )}

          {agentStep === 1 && (
            <ProviderChoices
              local={local}
              providers={providers}
              provider={agentProvider}
              chosen={chosen}
              choose={chooseProvider}
              openRuntimeSettings={openRuntimeSettings}
              labelledBy="agent-step-title"
              cliNote={
                chosen && (loginNote || billingNote) ? (
                  <>
                    {loginNote && <p className="agent-setup-hint">{loginNote}</p>}
                    {billingNote && <p className="agent-setup-hint warning">{billingNote}</p>}
                  </>
                ) : undefined
              }
              renderBee={(radio) =>
                local.enabled === true ? (
                  <BeeCard
                    radio={radio}
                    chosen={beeChosen}
                    choose={chooseBee}
                    api={local}
                    model={beeModel}
                    onModelChange={setBeeModel}
                    onReadyChange={setBeeReady}
                  />
                ) : (
                  <BeeCardShell radio={radio} chosen={beeChosen} choose={chooseBee}>
                    {beeChosen && local.enabled === false && (
                      <p className="openclaw-access-note">
                        {t(
                          "Bee 的服务商、API key 和模型配在运行 Agent 的那台电脑上：在那台电脑打开 Hive 网页的 设置 → Agent 运行时 → Bee 填好。",
                        )}
                      </p>
                    )}
                  </BeeCardShell>
                )
              }
            />
          )}

          {agentStep === 2 && !local.enabled && (
            <>
              <h4 id="command-access-title" className="command-access-title">
                {t("允许 {0} 在本机做什么？", { 0: agentProviderLabel(agentProvider) })}
              </h4>
              <AccessSelector
                className="agent-access-choices"
                value={accessBlocked ? undefined : agentAccess}
                onChange={(access) => {
                  setAccessConfirmed(true);
                  setAgentConnected(false);
                  chooseAgentAccess(access);
                }}
                provider={agentProvider}
                hostPlatform={local.hostPlatform}
                labelledBy="command-access-title"
              />
              {accessBlocked && (
                <p className="openclaw-access-note">
                  {t("这个运行时不支持只读限制，请明确选择权限。")}
                </p>
              )}
              <RuntimeAccessNote
                provider={agentProvider}
                access={accessBlocked ? undefined : agentAccess}
              />
            </>
          )}

          {agentStep === 2 &&
            (() => {
              // 复制命令这一整段：本机模式下折叠为"或复制命令"，否则直接展示
              const commandSection = (
                <>
                  {lanBlocked && (
                    <LanShareNote
                      message={t(
                        "局域网访问已关闭，别的电脑连不上，下面的命令只能在这台电脑上运行。",
                      )}
                      onOpen={lanBlocked.openSettings}
                    />
                  )}
                  <div className="command">
                    <div className="command-heading">
                      <span className="terminal-dots" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </span>
                      <small>{t("终端")}</small>
                      <ShareAddressSelect className="command-share-address" />
                    </div>
                    <code>{selectedAgentCommand}</code>
                    <Button
                      variant="primary"
                      size="sm"
                      className="command-copy"
                      disabled={!meta || !selectedAgentCommand || Boolean(nameProblem)}
                      onClick={() => void copyCommand(selectedAgentCommand)}
                    >
                      <Icon name={commandCopied ? "check" : "copy"} size={16} />
                      <span>{commandCopied ? t("已复制到剪贴板") : t("复制命令")}</span>
                    </Button>
                  </div>
                  {copyError && (
                    <p className="command-copy-error" role="alert">
                      {copyError}
                    </p>
                  )}
                  {meta?.agentCommand && !meta.agentCommand.startsWith("npx") && (
                    <p className="command-dev-note">
                      {t(
                        "开发模式命令：请在 superhive 仓库根目录的终端运行，使用的是当前仓库代码， 而非已发布的 npm 包。",
                      )}
                    </p>
                  )}
                  <ol className="agent-next-steps" aria-label={t("接入后的操作")}>
                    <li>
                      {t(
                        "在 {0} 所在电脑的终端运行这条命令，Agent 会加入所有房间并保持每个房间的独立上下文。",
                        { 0: agentProviderLabel(agentProvider) },
                      )}
                    </li>
                    <li>
                      {t("在消息中输入")} <code>@{name.trim()}</code>{" "}
                      {t("即可让它响应；没被 @ 时它只会旁听。")}
                    </li>
                    <li>
                      {t("终端按")} <kbd>Ctrl + C</kbd>{" "}
                      {t("即可让它离线。只想加入单个房间可在命令后追加")}{" "}
                      <code>{t("--room 房间ID")}</code>
                      {t("。")}
                    </li>
                  </ol>
                </>
              );
              return local.enabled ? (
                <>
                  <LocalLaunch
                    memory={launchMemory}
                    onBusy={setLaunchBusy}
                    onAccessChange={(access) => {
                      setAgentConnected(false);
                      chooseAgentAccess(access);
                    }}
                    rooms={rooms}
                    local={local}
                    provider={agentProvider}
                    access={agentAccess}
                    defaultName={name}
                    onNameChange={(next) => {
                      setCustomName(next);
                      setAgentConnected(false);
                    }}
                    identity={{
                      roomId,
                      ownerName: username,
                      value: identity,
                      onChange: changeIdentity,
                    }}
                    rejoin={rejoin}
                    takenNames={takenAgentNames}
                    providerLabel={agentProviderLabel(agentProvider)}
                    {...(agentProvider === "bee" && beeModel ? { model: beeModel } : {})}
                    onLaunched={() => {
                      setAgentConnected(true);
                      setCustomName(undefined);
                      setIdentity(rejoin?.identity ?? "");
                    }}
                    submitSlot={launchSlot}
                  >
                    {rejoin || !meta?.agentCommand ? null : commandSection}
                  </LocalLaunch>
                </>
              ) : (
                <>
                  {/* 房主找「在本机启动」找不到时：说清为什么，免得以为功能坏了 */}
                  {local.enabled === false && local.reason && (
                    <p className="local-launch-unavailable" role="note">
                      {t("不能在 Server 所在电脑上一键启动：{0}", { 0: local.reason })}
                    </p>
                  )}
                  <AgentIdentityField
                    value={identity}
                    onChange={changeIdentity}
                    hint={t("选填，仅本房间")}
                  />
                  {!accessBlocked && commandSection}
                </>
              );
            })()}
        </div>

        <footer className="agent-dialog-footer">
          {agentStep === 1 && local.enabled && (
            <div className="agent-dialog-links">
              <Button
                variant="ghost"
                size="sm"
                className="agent-runtime-link"
                onClick={() => openRuntimeSettings(chosen ? agentProvider : undefined)}
              >
                <Icon name="settings" size={15} />
                <span>
                  {chosen && agentProvider === "bee"
                    ? t("Bee 的更多配置")
                    : chosen
                      ? hasRuntimeConfig(agentProvider)
                        ? t("升级或调整 {0} 的配置", { 0: agentProviderLabel(agentProvider) })
                        : t("升级 {0}", { 0: agentProviderLabel(agentProvider) })
                      : t("升级 Agent 或调整配置")}
                </span>
              </Button>
            </div>
          )}
          {agentStep === 2 && (
            <div className="agent-dialog-links">
              <Tooltip content={showConnection ? undefined : t("查看连接信息")}>
                <Button
                  ref={connectionRef}
                  variant="ghost"
                  aria-haspopup="dialog"
                  aria-expanded={showConnection}
                  aria-label={t("查看连接信息")}
                  onClick={() => {
                    if (showConnection) returnFocus(connectionRef.current);
                    setShowConnection(!showConnection);
                  }}
                >
                  <Icon name="info" size={16} />
                  <span className="connection-label">{t("查看连接信息")}</span>
                </Button>
              </Tooltip>
              {showConnection && (
                <Popover
                  label={t("查看连接信息")}
                  className="connection-details"
                  anchorRef={connectionRef}
                  onClose={(outside) => {
                    setShowConnection(false);
                    if (outside) returnFocus(connectionRef.current);
                  }}
                >
                  {local.mode === "device" && local.hostLabel && (
                    <h3 dir="auto" aria-description={t("Server 所在电脑")}>
                      {local.hostLabel}
                    </h3>
                  )}
                  <dl>
                    <div>
                      <dt>{t("服务地址")}</dt>
                      <dd>
                        <code>{shareAddress.selected?.url ?? meta?.httpUrl ?? base}</code>
                      </dd>
                    </div>
                    <div>
                      <dt>Hive MCP</dt>
                      <dd>
                        <code>{meta?.mcpUrl ?? `${base}/mcp`}</code>
                      </dd>
                    </div>
                  </dl>
                </Popover>
              )}
              <Tooltip content={t("行为与安全规则")}>
                <a
                  className="agent-doc"
                  aria-label={t("行为与安全规则")}
                  href={`${base}/agent.md`}
                  target="_blank"
                  rel="noreferrer"
                >
                  <Icon name="shield" size={16} />
                  <span>{t("行为与安全规则")}</span>
                </a>
              </Tooltip>
            </div>
          )}
          <div className="agent-dialog-nav dialog-actions">
            {agentStep > 1 && (
              <Button
                disabled={launchBusy}
                aria-label={t("上一步")}
                onClick={() => {
                  setShowConnection(false);
                  goToAgentStep(1);
                }}
              >
                <span className="launch-back-label">{t("上一步")}</span>
                <span className="launch-back-icon">
                  <Icon name="arrow-left" size={16} />
                </span>
              </Button>
            )}
            {agentStep === 1 ? (
              <Tooltip
                content={
                  !chosen
                    ? t("先选一个 Agent")
                    : beeBlocked
                      ? t("先填好 Bee 的服务商、API key 和模型")
                      : undefined
                }
              >
                <Button
                  variant="primary"
                  disabled={!chosen || beeBlocked}
                  onClick={() => goToAgentStep(2)}
                >
                  <span>{t("下一步")}</span>
                  <Icon name="arrow-right" size={16} />
                </Button>
              </Tooltip>
            ) : agentConnected ? (
              <Button
                ref={doneRef}
                variant="primary"
                disabled={launchBusy}
                onClick={closeAgentDialog}
              >
                {t("完成")}
              </Button>
            ) : (
              local.enabled && <span ref={setLaunchSlot} className="agent-launch-slot" />
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}

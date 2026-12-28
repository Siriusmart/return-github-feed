import { useCallback, useEffect, useRef, useState } from "react";
import type { WorktreeDiscardPreview, WorktreeStatus } from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import { ConfirmPopover } from "./confirm-popover";
import { SheetPanel } from "./sheet-panel";
import { BranchGlyph, worktreeOperationLabel } from "./worktree-switcher";
import { t } from "./i18n";
import { DocsLink } from "./docs-link";
import { Button, IconButton } from "./button";
import { Checkbox } from "./checkbox";
import { Tooltip } from "./tooltip";

type WorktreeApi = Pick<
  LocalAgentsState,
  | "worktrees"
  | "cleanupWorktrees"
  | "configureWorktreeCleanup"
  | "cleanWorktreeBatch"
  | "repairWorktree"
  | "worktreeDiscardPreview"
  | "discardWorktree"
  | "canManage"
>;

function dependencyLabel(state: NonNullable<WorktreeStatus["dependencies"]>["state"]): string {
  switch (state) {
    case "preparing":
      return t("正在准备依赖");
    case "installed":
      return t("依赖已安装");
    case "linked":
      return t("依赖软链自主目录");
    default:
      return t("依赖没准备好");
  }
}

/**
 * 「任务目录」面板：从顶栏「⎇ 分支」下拉底部打开，只给本机房主、房间有仓库时用。
 * 列 Hive 登记的任务目录，清理、修复换过的分支、丢弃没合入的、这个房间的自动清理开关都在这里。
 */
export function WorktreePanel({
  roomId,
  roomName,
  api,
  onClose,
}: {
  roomId: string;
  roomName?: string;
  api: WorktreeApi;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<WorktreeStatus[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [automatic, setAutomatic] = useState<boolean>();
  const [confirmAuto, setConfirmAuto] = useState(false);
  const autoRef = useRef<HTMLInputElement>(null);
  const closeAutoConfirm = useCallback(() => {
    setConfirmAuto(false);
    autoRef.current?.focus();
  }, []);
  const [confirmCleanup, setConfirmCleanup] = useState(false);
  const [keepBranch, setKeepBranch] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<string>();
  const [batch, setBatch] = useState<{ id: string; count: number } | null>();
  const heads = useRef(new Map<string, string | undefined>());
  const refreshVersion = useRef(0);
  const configuring = useRef(false);
  const refresh = useCallback(
    async (fresh = false) => {
      if (configuring.current) return;
      const version = ++refreshVersion.current;
      try {
        const inventory = fresh
          ? await api.worktrees(roomId, { fresh: true })
          : await api.worktrees(roomId);
        const next = inventory.worktrees ?? [];
        if (version !== refreshVersion.current) return;
        setRows(next);
        setAutomatic(inventory.autoCleanup);
        setBatch(next.some((item) => item.removable) ? inventory.cleanupBatch : null);
        const previousHeads = heads.current;
        setSelected((current) =>
          current.filter((id) =>
            next.some(
              (item) =>
                item.worktree.id === id &&
                item.removable &&
                previousHeads.get(id) === item.headCommit,
            ),
          ),
        );
        heads.current = new Map(next.map((item) => [item.worktree.id, item.headCommit]));
        setError(undefined);
      } catch (reason) {
        if (version === refreshVersion.current)
          setError(reason instanceof Error ? reason.message : String(reason));
      } finally {
        if (version === refreshVersion.current) setLoading(false);
      }
    },
    [api.worktrees, roomId],
  );
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  const eligible = rows.filter((item) => item.removable);
  const picked = rows.filter(
    (item) => selected.includes(item.worktree.id) && item.removable && item.headCommit,
  );
  const clean = async () => {
    refreshVersion.current++;
    setBusy(true);
    setResult(undefined);
    try {
      const response = await api.cleanupWorktrees(roomId, {
        items: picked.map((item) => ({ id: item.worktree.id, headCommit: item.headCommit! })),
        deleteBranch: !keepBranch,
      });
      const removed = response.results.filter((item) => item.removed).length;
      setResult(
        t("已清理 {0} 个目录，保留 {1} 个。", { 0: removed, 1: response.results.length - removed }),
      );
      const problems = response.results.flatMap((item) =>
        item.error || item.branchError ? [item.error ?? item.branchError!] : [],
      );
      if (problems.length) setResult((current) => `${current}\n${problems.join("\n")}`);
      setSelected([]);
      setConfirmCleanup(false);
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const repair = async (item: WorktreeStatus, action: "restore" | "adopt") => {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    try {
      await api.repairWorktree(roomId, item.worktree.id, action);
      setResult(
        action === "restore"
          ? t("已切回登记的分支 {0}。", { 0: item.worktree.branch })
          : t("已按当前分支 {0} 重新登记。", { 0: item.branchSwitched?.current ?? "" }),
      );
      await refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const [discarding, setDiscarding] = useState<{
    item: WorktreeStatus;
    preview: WorktreeDiscardPreview;
  }>();
  const previewDiscard = async (item: WorktreeStatus) => {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    try {
      setDiscarding({ item, preview: await api.worktreeDiscardPreview(roomId, item.worktree.id) });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const discard = async () => {
    if (!discarding) return;
    const { item, preview } = discarding;
    refreshVersion.current++;
    setBusy(true);
    setResult(undefined);
    try {
      const response = await api.discardWorktree(roomId, item.worktree.id, preview.headCommit);
      setResult(
        [
          t("已丢弃并删除 {0}，丢掉 {1} 个提交。", {
            0: item.worktree.branch,
            1: response.discarded.length,
          }),
          ...(response.branchError ? [response.branchError] : []),
        ].join("\n"),
      );
      setDiscarding(undefined);
      await refresh();
    } catch (reason) {
      // 被拒（比如分支又有了新提交）：按最新状态重列，再说明原因，免得刷新把提示清掉
      setDiscarding(undefined);
      await refresh();
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const configure = async (enabled: boolean) => {
    // 保存前发出的查询不能覆盖新开关，保存期间的轮询也等下一次再读。
    refreshVersion.current++;
    configuring.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await api.configureWorktreeCleanup(roomId, enabled);
      setAutomatic(enabled);
      if (enabled) setBatch(null);
    } catch (reason) {
      // 回执丢失时服务端可能已经保存。回读失败时保持禁用，避免继续按旧值操作。
      setAutomatic(undefined);
      configuring.current = false;
      await refresh();
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setConfirmAuto(false);
      configuring.current = false;
      setBusy(false);
    }
  };
  return (
    <SheetPanel
      storageKey="superhive.worktrees"
      className="worktree-sheet"
      defaultMaximized={false}
      icon={<BranchGlyph size={15} />}
      title={t("任务目录")}
      subtitle={roomName}
      closeLabel={t("关闭任务目录面板")}
      onClose={onClose}
      actions={
        <IconButton label={t("刷新")} disabled={busy} onClick={() => void refresh(true)}>
          <svg
            width="15"
            height="15"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" />
          </svg>
        </IconButton>
      }
    >
      <section className="worktree-panel">
        <p className="worktree-intro">
          {t("一条开发任务一个目录；合入后安全回收，不删除聊天记录。")}{" "}
          <DocsLink to="worktrees">{t("任务目录指南")}</DocsLink>
        </p>
        {/* 这个房间的自动清理开关，管的就是下面这份清单，所以放在清单上面。
            开启要确认：就地弹一个轻量确认气泡，确认后才勾上；关闭不用确认 */}
        <div className="worktree-auto-setting">
          <label className="worktree-auto">
            <Checkbox
              ref={autoRef}
              checked={automatic ?? false}
              aria-expanded={confirmAuto}
              disabled={automatic === undefined || busy || !api.canManage}
              onChange={(event) =>
                event.target.checked ? setConfirmAuto(true) : void configure(false)
              }
            />
            <span>
              <strong>{t("自动清理已合入的任务目录")}</strong>
              <small>
                {t(
                  "新房间默认开启，已有房间保留原设置。只清理已登记、干净且空闲的目录。依赖、构建产物和 output 下的截图录屏会一起删除。",
                )}
              </small>
            </span>
          </label>
          {confirmAuto && (
            <ConfirmPopover
              ariaLabel={t("确认开启自动清理")}
              message={t("开启后符合安全条件的目录会直接回收，不再逐次询问。")}
              confirmLabel={t("开启")}
              cancelLabel={t("取消")}
              anchorRef={autoRef}
              busy={busy}
              onConfirm={() => void configure(true)}
              onCancel={closeAutoConfirm}
            />
          )}
        </div>
        {batch && (
          <div className="worktree-batch" role="status">
            <span>{t("{0} 个任务目录已合入，可清理。", { 0: batch.count })}</span>
            <Button
              variant="primary"
              size="sm"
              disabled={busy || !api.canManage}
              onClick={async () => {
                setBusy(true);
                try {
                  await api.cleanWorktreeBatch(roomId, batch.id);
                  setResult(t("已提交批量清理请求，完成后通知。"));
                  setBatch(null);
                } catch (reason) {
                  setError(String(reason));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t("清理这批目录")}
            </Button>
          </div>
        )}
        {loading && <p role="status">{t("正在核对任务目录…")}</p>}
        {!loading && rows.length === 0 && !error && (
          <p className="worktree-empty">
            {t("还没有 Hive 登记的任务目录。手工建立的目录不会被接管或删除。")}
          </p>
        )}
        <div className="worktree-rows">
          {rows.map((item) => (
            <div className="worktree-entry" key={item.worktree.id}>
              <label className={`worktree-row ${item.removable ? "eligible" : ""}`}>
                <Checkbox
                  aria-label={`${t("选择目录")} ${item.worktree.branch}`}
                  checked={selected.includes(item.worktree.id)}
                  disabled={!item.removable || busy || !api.canManage}
                  onChange={(event) =>
                    setSelected((current) =>
                      event.target.checked
                        ? [...current, item.worktree.id]
                        : current.filter((id) => id !== item.worktree.id),
                    )
                  }
                />
                <div className="worktree-identity">
                  <strong>
                    <code>{item.worktree.branch}</code>
                  </strong>
                  <small>
                    {item.worktree.agentName} · {item.worktree.slug}
                  </small>
                  <code className="worktree-path">{item.worktree.path}</code>
                  <div className="worktree-statuses">
                    {/* 换了分支时没法判断登记的分支合没合入，不显示 */}
                    {!item.branchSwitched && (
                      <span className={item.merged ? "passed" : ""}>
                        {item.merged ? t("已合入") : t("尚未合入")}
                      </span>
                    )}
                    {item.operation && (
                      <Tooltip content={t("做完或放弃以后才能清理")}>
                        <span className="warning">{worktreeOperationLabel(item.operation)}</span>
                      </Tooltip>
                    )}
                    <span>
                      {item.dirty || item.untracked ? t("有未提交文件") : t("工作区干净")}
                    </span>
                    {item.ignored && (
                      <span className="warning">{t("有忽略文件，需先自行处理")}</span>
                    )}
                    {item.dependencies && item.dependencies.state !== "skipped" && (
                      <Tooltip content={item.dependencies.message}>
                        <span className={item.dependencies.state === "failed" ? "warning" : ""}>
                          {dependencyLabel(item.dependencies.state)}
                        </span>
                      </Tooltip>
                    )}
                    {item.activeInvocationIds.length > 0 && <span>{t("有任务占用")}</span>}
                    {item.removable && <span className="passed">{t("可清理")}</span>}
                  </div>
                  {item.ignoredFiles && item.ignoredFiles.length > 0 && (
                    <small className="worktree-ignored">
                      {t("挡住清理的忽略文件：{0}", { 0: item.ignoredFiles.join(t("、")) })}
                    </small>
                  )}
                  {item.error && !item.branchSwitched && <small role="alert">{item.error}</small>}
                </div>
              </label>
              {item.discardable && api.canManage && (
                <div className="worktree-toolbar worktree-discard">
                  <Button
                    size="sm"
                    tone="danger"
                    disabled={busy || Boolean(discarding)}
                    onClick={() => void previewDiscard(item)}
                  >
                    {t("丢弃并删除")}
                  </Button>
                  <small>
                    {t(
                      "还没合入：变基或解过冲突后合入的，git 认不出来，确认内容已进主分支再丢弃。",
                    )}
                  </small>
                </div>
              )}
              {discarding?.item.worktree.id === item.worktree.id && (
                <div className="worktree-confirmation worktree-discard-confirm" role="alert">
                  <strong>{t("确认丢弃 {0}？", { 0: item.worktree.branch })}</strong>
                  <p>
                    {t(
                      "下面这些提交不在主分支上，会随目录和分支一起删掉，找不回来。删除前会重新核对：有改动、任务占用或分支又有新提交就不删。",
                    )}
                  </p>
                  <ul className="worktree-discard-commits">
                    {discarding.preview.commits.map((commit) => (
                      <li key={commit.hash}>
                        <code>{commit.hash.slice(0, 7)}</code> {commit.subject}
                      </li>
                    ))}
                  </ul>
                  {discarding.preview.total > discarding.preview.commits.length && (
                    <small>
                      {t("还有 {0} 个提交没列出。", {
                        0: discarding.preview.total - discarding.preview.commits.length,
                      })}
                    </small>
                  )}
                  <div className="dialog-actions">
                    <Button size="sm" disabled={busy} onClick={() => setDiscarding(undefined)}>
                      {t("取消")}
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={busy || !api.canManage}
                      onClick={() => void discard()}
                    >
                      {t("确认丢弃并删除")}
                    </Button>
                  </div>
                </div>
              )}
              {item.branchSwitched && (
                <div className="worktree-switched" role="alert">
                  <strong>
                    {t("分支已被切换：登记 {0}，当前 {1}", {
                      0: item.branchSwitched.registered,
                      1: item.branchSwitched.current,
                    })}
                  </strong>
                  <p>
                    {t(
                      "处理前 Agent 不会再沿用这个目录，也不会自动清理。切回只在没有未提交文件时可用；重新登记要求新分支没被别的任务线占用。两种都要等占用它的任务结束。",
                    )}
                  </p>
                  <div className="worktree-toolbar">
                    <Button
                      size="sm"
                      disabled={
                        busy ||
                        !api.canManage ||
                        item.dirty ||
                        item.untracked ||
                        item.activeInvocationIds.length > 0
                      }
                      onClick={() => void repair(item, "restore")}
                    >
                      {t("切回登记分支")}
                    </Button>
                    <Button
                      size="sm"
                      disabled={busy || !api.canManage || item.activeInvocationIds.length > 0}
                      onClick={() => void repair(item, "adopt")}
                    >
                      {t("按当前分支重新登记")}
                    </Button>
                  </div>
                  {(item.dirty || item.untracked) && (
                    <small>
                      {t("目录里有未提交或未跟踪的文件，不能切回；可以按当前分支重新登记。")}
                    </small>
                  )}
                  {item.activeInvocationIds.length > 0 && (
                    <small>{t("还有任务在用这个目录，结束后才能处理。")}</small>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
        {rows.length > 0 && (
          <div className="worktree-toolbar">
            <Button
              size="sm"
              disabled={!eligible.length || busy || !api.canManage}
              onClick={() => setSelected(eligible.map((item) => item.worktree.id))}
            >
              {t("选择可清理项（{0}）", { 0: eligible.length })}
            </Button>
            <Button
              size="sm"
              disabled={!picked.length || busy || !api.canManage}
              onClick={() => setConfirmCleanup(true)}
            >
              {t("清理选中（{0}）", { 0: picked.length })}
            </Button>
          </div>
        )}
        {confirmCleanup && (
          <div className="worktree-confirmation" role="alert">
            <strong>{t("确认移除这些目录？")}</strong>
            <p>{t("删除前重新核对文件、合入证据和任务占用；检查不通过就保留，不强删。")}</p>
            {picked.map((item) => (
              <code key={item.worktree.id}>{item.worktree.path}</code>
            ))}
            <label>
              <Checkbox
                checked={keepBranch}
                onChange={(event) => setKeepBranch(event.target.checked)}
              />
              {t("保留分支")}
            </label>
            <p>{t("不保留时也只用安全删除；squash 后 Git 拒绝删分支就保留并告知。")}</p>
            <div className="dialog-actions">
              <Button size="sm" disabled={busy} onClick={() => setConfirmCleanup(false)}>
                {t("取消")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={busy || !picked.length || !api.canManage}
                onClick={() => void clean()}
              >
                {t("确认清理")}
              </Button>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="room-dialog-error">
            {error}
          </p>
        )}
        {result && (
          <p role="status" className="worktree-result">
            {result}
          </p>
        )}
      </section>
    </SheetPanel>
  );
}

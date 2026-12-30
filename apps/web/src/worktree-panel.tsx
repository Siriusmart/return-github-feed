import { useCallback, useEffect, useRef, useState } from "react";
import type {
  WorktreeDiscardPreview,
  WorktreeLeftoversPreview,
  WorktreeStatus,
} from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import { useWorktreeCleanup, WorktreeAutoCleanup } from "./worktree-auto-cleanup";
import { SheetPanel } from "./sheet-panel";
import { BranchGlyph } from "./worktree-switcher";
import { ManualWorktrees } from "./worktree-manual";
import {
  CheckoutStatus,
  DiscardReview,
  LeftoverReview,
  useSensitiveConfirm,
} from "./worktree-review";
import { formatRelativeTime } from "./whiteboard";
import { t } from "./i18n";
import { worktreeErrorText } from "./worktree-error";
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
  | "worktreeLeftovers"
  | "manualWorktrees"
  | "manualWorktreePreview"
  | "removeManualWorktree"
  | "canManage"
>;

// 旧版登记的工作树可能在同一路径、同一提交上被重建，不能沿用之前的选择或确认。
function sameCheckout(previous: WorktreeStatus | undefined, current: WorktreeStatus | undefined) {
  return (
    previous &&
    current &&
    previous.worktree.branch === current.worktree.branch &&
    previous.headCommit === current.headCommit &&
    previous.legacyCheckout === current.legacyCheckout &&
    // 别的窗口或 Agent 又选过「保留分支」，这边还没看到，不能照旧连分支一起删。
    previous.worktree.keepBranch === current.worktree.keepBranch &&
    // 丢弃失败过一次，之前打开的确认框就作废，要重新核对提交。
    previous.worktree.discardRevision === current.worktree.discardRevision
  );
}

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

/** 能选中清理：干净的直接清，只留有忽略文件的要先看过文件清单 */
const cleanable = (item: WorktreeStatus | undefined) => Boolean(item?.removable || item?.clearable);

type Remote = Awaited<ReturnType<WorktreeApi["worktrees"]>>["remote"];
type CleanupResult = Awaited<ReturnType<WorktreeApi["cleanupWorktrees"]>>["results"][number];

function branchWarning(
  result: Pick<CleanupResult, "branchDeleted" | "branchError" | "branchErrorText">,
  requestedBranch?: string,
) {
  const reason = worktreeErrorText(result.branchErrorText, result.branchError);
  if (reason?.trim()) return reason;
  if (requestedBranch && result.branchDeleted !== true)
    return t("无法确认分支 {0} 是否已删除。", { 0: requestedBranch });
  // 分支已删但恢复失败时，Git 的错误输出可能为空。
  if (result.branchDeleted === true && (reason !== undefined || result.branchErrorText))
    return t("服务器发出了分支警告，但未提供详情。");
}

function remoteNote(remote: NonNullable<Remote>): string {
  if (remote.failed)
    return t("刚才没连上远端，先按本机上次取到的 {0} 判断是否合入。", { 0: remote.name });
  if (remote.checkedAt)
    return t("按 {0} 判断是否合入，最近更新：{1}。", {
      0: remote.name,
      1: formatRelativeTime(remote.checkedAt, Date.now()),
    });
  return t("按 {0} 判断是否合入。别处刚合入的，点右上角「刷新」取最新。", { 0: remote.name });
}

/**
 * 「任务目录」面板：从顶栏「⎇ 分支」下拉底部打开，只给本机房主、房间有仓库时用。
 * 列 Hive 登记的任务目录，清理、修复换过的分支、丢弃没合入的、这个房间的自动清理开关都在这里；
 * 仓库里不是 Hive 建的工作树单独列在最下面。
 */
export function WorktreePanel({
  roomId,
  roomCreatedAt,
  roomWorkspace,
  roomName,
  api,
  onClose,
}: {
  roomId: string;
  roomCreatedAt?: string;
  roomWorkspace?: string;
  roomName?: string;
  api: WorktreeApi;
  onClose: () => void;
}) {
  const [rows, setRows] = useState<WorktreeStatus[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmCleanup, setConfirmCleanup] = useState(false);
  const [keepBranch, setKeepBranch] = useState(false);
  const [working, setBusy] = useState(false);
  const [result, setResult] = useState<string>();
  const [batch, setBatch] = useState<{ id: string; count: number } | null>();
  const [discarding, setDiscarding] = useState<{
    item: WorktreeStatus;
    preview: WorktreeDiscardPreview;
  }>();
  /** 选中项里留有文件的那些，打开确认框时取到的清单 */
  const [leftovers, setLeftovers] = useState(new Map<string, WorktreeLeftoversPreview>());
  const sensitive = useSensitiveConfirm();
  const [remote, setRemote] = useState<Remote>();
  const [manualVersion, setManualVersion] = useState(0);
  const confirmation = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (confirmCleanup) confirmation.current?.scrollIntoView?.({ block: "nearest" });
  }, [confirmCleanup]);
  const listed = useRef(new Map<string, WorktreeStatus>());
  const applyInventory = useCallback((inventory: Awaited<ReturnType<WorktreeApi["worktrees"]>>) => {
    const next = inventory.worktrees ?? [];
    setRows(next);
    setRemote(inventory.remote);
    setBatch(
      !inventory.autoCleanup && next.some((item) => item.removable) ? inventory.cleanupBatch : null,
    );
    const previous = listed.current;
    const updated = new Map(next.map((item) => [item.worktree.id, item]));
    listed.current = updated;
    setSelected((current) =>
      current.filter(
        (id) => cleanable(updated.get(id)) && sameCheckout(previous.get(id), updated.get(id)),
      ),
    );
    setDiscarding((current) => {
      if (!current) return;
      const item = updated.get(current.item.worktree.id);
      return item?.discardable && sameCheckout(current.item, item) ? current : undefined;
    });
  }, []);
  const cleanup = useWorktreeCleanup(api, roomId, roomCreatedAt, applyInventory);
  const { refresh, refreshVersion, loading, error, setError } = cleanup;
  const busy = working || cleanup.saving;
  // 开关保存后重新核对清单。回读失败时仍可刷新、取消，但不能按旧清单操作。
  const actionsDisabled =
    busy || !cleanup.listReady || !api.canManage || cleanup.automatic === undefined;
  const eligible = rows.filter((item) => item.removable);
  const picked = rows.filter(
    (item) => selected.includes(item.worktree.id) && cleanable(item) && item.headCommit,
  );
  const reviews = picked.flatMap((item) => {
    const preview = item.removable ? undefined : leftovers.get(item.worktree.id);
    return preview ? [{ item, preview }] : [];
  });
  const unreviewed = picked.some((item) => !item.removable && !leftovers.has(item.worktree.id));
  const needsConfirm = sensitive.pending(
    reviews.map(({ item, preview }) => ({ ...preview, path: item.worktree.path })),
  );
  const discardingList = discarding && {
    ...discarding.preview,
    path: discarding.item.worktree.path,
  };
  /** 留有文件的先取清单，再打开确认框 */
  const reviewCleanup = async (items: WorktreeStatus[]) => {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    try {
      const next = new Map<string, WorktreeLeftoversPreview>();
      for (const item of items)
        if (!item.removable)
          next.set(item.worktree.id, await api.worktreeLeftovers(roomId, item.worktree.id));
      // 取清单时可能又刷新过，变了的要重新选
      const current = items.filter((item) =>
        sameCheckout(item, listed.current.get(item.worktree.id)),
      );
      setDiscarding(undefined);
      setLeftovers(next);
      sensitive.reset();
      // 上次选过保留、没清成的，这次默认还是保留
      setKeepBranch(current.some((item) => item.worktree.keepBranch));
      setSelected(current.map((item) => item.worktree.id));
      setConfirmCleanup(current.length > 0);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setBusy(false);
    }
  };
  const clean = async () => {
    refreshVersion.current++;
    setBusy(true);
    setResult(undefined);
    try {
      const response = await api.cleanupWorktrees(roomId, {
        items: picked.map((item) => ({
          id: item.worktree.id,
          headCommit: item.headCommit!,
          ...(item.legacyCheckout ? { legacyCheckout: item.legacyCheckout } : {}),
          ...(!item.removable && leftovers.has(item.worktree.id)
            ? { leftovers: leftovers.get(item.worktree.id)!.leftovers.confirmation }
            : {}),
          ...(item.worktree.keepBranch ? { keepBranch: item.worktree.keepBranch } : {}),
        })),
        deleteBranch: !keepBranch,
      });
      const removed = response.results.filter((item) => item.removed).length;
      const branches = new Map(picked.map(({ worktree }) => [worktree.id, worktree.branch]));
      const summary = t("已清理 {0} 个目录，保留 {1} 个。", {
        0: removed,
        1: response.results.length - removed,
      });
      const problems = response.results.map(
        (item) =>
          item.error ||
          branchWarning(item, item.removed && !keepBranch ? branches.get(item.id) : undefined),
      );
      setResult([summary, ...problems].filter(Boolean).join("\n"));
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
  const previewDiscard = async (item: WorktreeStatus) => {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    try {
      const preview = await api.worktreeDiscardPreview(roomId, item.worktree.id);
      const current = listed.current.get(item.worktree.id);
      if (current?.discardable && sameCheckout(item, current)) {
        sensitive.reset();
        setConfirmCleanup(false);
        setDiscarding({ item, preview });
      }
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
      const response = item.legacyCheckout
        ? await api.discardWorktree(roomId, item.worktree.id, preview, item.legacyCheckout)
        : await api.discardWorktree(roomId, item.worktree.id, preview);
      // 分支没删时，discarded 也会带回预览过的提交清单。
      const { branch, path } = item.worktree;
      const summary =
        response.branchDeleted === true
          ? t("已丢弃并删除 {0}，丢掉 {1} 个提交。", { 0: branch, 1: response.discarded.length })
          : t("已删除任务目录 {0}。", { 0: path });
      setResult([summary, branchWarning(response, branch)].filter(Boolean).join("\n"));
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
        <IconButton
          label={t("刷新")}
          disabled={busy}
          onClick={() => {
            // 先等主清单：它会顺带取一次远端主分支，手工目录再按最新的判断
            void refresh(true).then(() => setManualVersion((version) => version + 1));
          }}
        >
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
          {remote && remoteNote(remote)} <DocsLink to="worktrees">{t("任务目录指南")}</DocsLink>
        </p>
        <WorktreeAutoCleanup state={cleanup} disabled={working || !api.canManage} />
        {batch && !cleanup.automatic && (
          <div className="worktree-batch" role="status">
            <span>{t("{0} 个任务目录已合入，可清理。", { 0: batch.count })}</span>
            <Button
              variant="primary"
              size="sm"
              disabled={actionsDisabled}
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
          <p className="worktree-empty">{t("还没有 Hive 登记的任务目录。")}</p>
        )}
        <div className="worktree-rows">
          {rows.map((item) => (
            <div className="worktree-entry" key={item.worktree.id}>
              <label className={`worktree-row ${item.removable ? "eligible" : ""}`}>
                <Checkbox
                  aria-label={`${t("选择目录")} ${item.worktree.branch}`}
                  checked={selected.includes(item.worktree.id)}
                  disabled={!cleanable(item) || actionsDisabled || confirmCleanup}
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
                    {/* 换了分支时没法判断登记的分支合没合入，只说有没有未提交的文件 */}
                    {item.branchSwitched ? (
                      <span>
                        {item.dirty || item.untracked ? t("有未提交文件") : t("工作区干净")}
                      </span>
                    ) : (
                      !item.error && <CheckoutStatus item={item} />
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
                  {item.legacyCheckout && (
                    <small>{t("旧版登记的目录不会自动清理。请房主核对路径后手动处理。")}</small>
                  )}
                  {item.ignoredFiles && item.ignoredFiles.length > 0 && (
                    <small className="worktree-ignored">
                      {t("留下的文件：{0}", { 0: item.ignoredFiles.join(t("、")) })}
                    </small>
                  )}
                  {item.error && !item.branchSwitched && (
                    <small role="alert">{worktreeErrorText(item.errorText, item.error)}</small>
                  )}
                </div>
              </label>
              {item.clearable && api.canManage && (
                <div className="worktree-toolbar worktree-discard">
                  <Button
                    size="sm"
                    disabled={actionsDisabled || confirmCleanup}
                    onClick={() => void reviewCleanup([item])}
                  >
                    {t("查看文件并清理")}
                  </Button>
                  <small>{t("代码已经合入，只剩没提交的本地文件。看过清单再一起删。")}</small>
                </div>
              )}
              {item.discardable && api.canManage && (
                <div className="worktree-toolbar worktree-discard">
                  <Button
                    size="sm"
                    tone="danger"
                    disabled={actionsDisabled || Boolean(discarding)}
                    onClick={() => void previewDiscard(item)}
                  >
                    {t("丢弃并删除")}
                  </Button>
                  <small>
                    {t("没认出已合入。点开会逐行核对，列出主分支上找不到的改动，再决定删不删。")}
                  </small>
                </div>
              )}
              {discarding?.item.worktree.id === item.worktree.id && (
                <div className="worktree-confirmation worktree-discard-confirm" role="alert">
                  <strong>{t("确认丢弃 {0}？", { 0: item.worktree.branch })}</strong>
                  <p>
                    {t(
                      "未合入主分支的提交一旦丢弃，可能无法恢复。删除前会重新核对，若文件有改动、目录被任务占用或分支有新提交，就停止删除。移除目录后，Hive 会尝试删除本地分支。请核对删除结果。",
                    )}
                  </p>
                  <DiscardReview preview={discarding.preview} />
                  {discarding.preview.leftovers && (
                    <LeftoverReview
                      leftovers={discarding.preview.leftovers}
                      confirmed={sensitive.isConfirmed(discardingList!)}
                      onConfirm={(checked) => sensitive.confirm(discardingList!, checked)}
                    />
                  )}
                  <div className="dialog-actions">
                    <Button size="sm" disabled={busy} onClick={() => setDiscarding(undefined)}>
                      {t("取消")}
                    </Button>
                    <Button
                      variant="danger"
                      size="sm"
                      disabled={
                        actionsDisabled || sensitive.pending(discardingList ? [discardingList] : [])
                      }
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
                        actionsDisabled ||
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
                      disabled={actionsDisabled || item.activeInvocationIds.length > 0}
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
              disabled={!eligible.length || actionsDisabled || confirmCleanup}
              onClick={() => setSelected(eligible.map((item) => item.worktree.id))}
            >
              {t("选择可清理项（{0}）", { 0: eligible.length })}
            </Button>
            <Button
              size="sm"
              disabled={!picked.length || actionsDisabled || confirmCleanup}
              onClick={() => void reviewCleanup(picked)}
            >
              {t("清理选中（{0}）", { 0: picked.length })}
            </Button>
          </div>
        )}
        {confirmCleanup && (
          <div className="worktree-confirmation" role="alert" ref={confirmation}>
            <strong>{t("确认移除这些目录？")}</strong>
            <p>{t("删除前重新核对文件、合入证据和任务占用；检查不通过就保留，不强删。")}</p>
            {picked
              .filter((item) => item.removable)
              .map((item) => (
                <code key={item.worktree.id}>{item.worktree.path}</code>
              ))}
            {reviews.map(({ item, preview }) => {
              const list = { ...preview, path: item.worktree.path };
              return (
                <div className="worktree-manual-preview" key={item.worktree.id}>
                  <code>{list.path}</code>
                  <LeftoverReview
                    leftovers={preview.leftovers}
                    confirmed={sensitive.isConfirmed(list)}
                    onConfirm={(checked) => sensitive.confirm(list, checked)}
                  />
                </div>
              );
            })}
            <label>
              <Checkbox
                checked={keepBranch}
                onChange={(event) => setKeepBranch(event.target.checked)}
              />
              {t("保留分支")}
            </label>
            <p>
              {t(
                "勾选「保留分支」可只清理目录。不勾选时，Hive 还会尝试删除对应的本地分支。请核对清理结果。",
              )}
            </p>
            <div className="dialog-actions">
              <Button size="sm" disabled={busy} onClick={() => setConfirmCleanup(false)}>
                {t("取消")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={actionsDisabled || !picked.length || unreviewed || needsConfirm}
                onClick={() => void clean()}
              >
                {t("确认清理")}
              </Button>
            </div>
          </div>
        )}
        {roomCreatedAt && roomWorkspace && (
          <ManualWorktrees
            key={JSON.stringify([roomId, roomCreatedAt, roomWorkspace])}
            roomId={roomId}
            roomCreatedAt={roomCreatedAt}
            workspace={roomWorkspace}
            api={api}
            version={manualVersion}
            disabled={actionsDisabled}
          />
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

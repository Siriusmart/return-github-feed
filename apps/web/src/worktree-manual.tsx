import { useCallback, useEffect, useRef, useState } from "react";
import type { ManualWorktree, ManualWorktreePreview } from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { t } from "./i18n";
import { formatRelativeTime } from "./whiteboard";
import { CheckoutStatus, DiscardReview, LeftoverReview } from "./worktree-review";

type ManualApi = Pick<
  LocalAgentsState,
  "manualWorktrees" | "manualWorktreePreview" | "removeManualWorktree" | "canManage"
>;

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));
const label = (item: Pick<ManualWorktree, "branch" | "headCommit">) =>
  item.branch ?? t("不在分支上（{0}）", { 0: item.headCommit?.slice(0, 7) ?? "?" });

/**
 * 仓库里不是 Hive 建的工作树。Hive 不接管、不自动清理，只让房主看过清单后删掉；
 * 每次都先取一遍预览，删的时候 Server 按预览的凭据重新核对。
 */
export function ManualWorktrees({
  roomId,
  api,
  version,
  disabled,
}: {
  roomId: string;
  api: ManualApi;
  /** 点「刷新」后变一次，跟着重新读 */
  version: number;
  disabled: boolean;
}) {
  const { manualWorktrees, manualWorktreePreview, removeManualWorktree } = api;
  const [rows, setRows] = useState<ManualWorktree[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [previews, setPreviews] = useState<ManualWorktreePreview[]>();
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<string>();
  const request = useRef(0);
  const confirmation = useRef<HTMLDivElement>(null);
  const reload = useCallback(
    async (fresh: boolean) => {
      const current = ++request.current;
      try {
        const next = fresh
          ? await manualWorktrees(roomId, { fresh: true })
          : await manualWorktrees(roomId);
        if (current !== request.current) return;
        setRows(next);
        setSelected((paths) =>
          paths.filter((path) => next.some((item) => item.path === path && item.removable)),
        );
        setError(undefined);
      } catch (reason) {
        if (current === request.current) setError(errorText(reason));
      }
    },
    [manualWorktrees, roomId],
  );
  useEffect(() => {
    setPreviews(undefined);
    void reload(version > 0);
    return () => {
      request.current++;
    };
  }, [reload, version]);
  useEffect(() => {
    if (previews) confirmation.current?.scrollIntoView?.({ block: "nearest" });
  }, [previews]);

  const review = async (paths: string[]) => {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    setConfirmed(false);
    const current = request.current;
    try {
      const next: ManualWorktreePreview[] = [];
      for (const path of paths) next.push(await manualWorktreePreview(roomId, path));
      if (current !== request.current) return;
      setSelected(paths);
      setPreviews(next);
    } catch (reason) {
      setPreviews(undefined);
      await reload(true);
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!previews) return;
    setBusy(true);
    const problems: string[] = [];
    let removed = 0;
    for (const preview of previews) {
      try {
        const response = await removeManualWorktree(roomId, preview);
        removed++;
        if (response.branchError) problems.push(response.branchError);
      } catch (reason) {
        problems.push(errorText(reason));
      }
    }
    setPreviews(undefined);
    setSelected([]);
    await reload(true);
    setResult(
      [
        t("已删除 {0} 个目录，保留 {1} 个。", { 0: removed, 1: previews.length - removed }),
        ...problems,
      ].join("\n"),
    );
    setBusy(false);
  };

  if (!rows.length && !error && !result) return null;
  const blocked = busy || disabled || !api.canManage;
  const merged = rows.filter((item) => item.removable && item.merged && !item.ignored);
  const needsConfirm = previews?.some((item) => item.leftovers?.sensitive.length);
  return (
    <section className="worktree-manual" aria-label={t("不是 Hive 建的目录")}>
      <h3>{t("不是 Hive 建的目录（{0}）", { 0: rows.length })}</h3>
      <p>
        {t(
          "自己跑 git worktree add 建的，不会自动清理。Hive 不知道有没有人正在里面干活，删之前先看一眼。",
        )}
      </p>
      <div className="worktree-rows">
        {rows.map((item) => (
          <div className="worktree-entry" key={item.path}>
            <label className={`worktree-row ${item.removable ? "eligible" : ""}`}>
              <Checkbox
                aria-label={`${t("选择目录")} ${item.path}`}
                checked={selected.includes(item.path)}
                disabled={!item.removable || blocked || Boolean(previews)}
                onChange={(event) =>
                  setSelected((current) =>
                    event.target.checked
                      ? [...current, item.path]
                      : current.filter((path) => path !== item.path),
                  )
                }
              />
              <div className="worktree-identity">
                <strong>
                  <code>{label(item)}</code>
                </strong>
                <code className="worktree-path">{item.path}</code>
                <div className="worktree-statuses">
                  {!item.error && <CheckoutStatus item={item} />}
                  {item.blocked && (
                    <span className="warning">
                      {item.blocked === "locked"
                        ? t("被 Git 锁住")
                        : t("是房间或 Agent 的工作目录")}
                    </span>
                  )}
                  {item.activeAt && (
                    <span>
                      {t("最近提交或切换分支：{0}", {
                        0: formatRelativeTime(item.activeAt, Date.now()),
                      })}
                    </span>
                  )}
                </div>
                {item.error && <small role="alert">{item.error}</small>}
              </div>
            </label>
            {item.removable && api.canManage && (
              <div className="worktree-toolbar worktree-discard">
                <Button
                  size="sm"
                  tone="danger"
                  disabled={blocked || Boolean(previews)}
                  aria-label={`${t("查看并删除")} ${item.path}`}
                  onClick={() => void review([item.path])}
                >
                  {t("查看并删除")}
                </Button>
              </div>
            )}
          </div>
        ))}
      </div>
      {rows.some((item) => item.removable) && (
        <div className="worktree-toolbar">
          <Button
            size="sm"
            disabled={!merged.length || blocked || Boolean(previews)}
            onClick={() => setSelected(merged.map((item) => item.path))}
          >
            {t("选择已合入的（{0}）", { 0: merged.length })}
          </Button>
          <Button
            size="sm"
            disabled={!selected.length || blocked || Boolean(previews)}
            onClick={() => void review(selected)}
          >
            {t("查看并删除选中（{0}）", { 0: selected.length })}
          </Button>
        </div>
      )}
      {previews && (
        <div className="worktree-confirmation" role="alert" ref={confirmation}>
          <strong>{t("确认删除这 {0} 个目录？", { 0: previews.length })}</strong>
          <p>{t("删除前会重新核对。看过清单之后有任何变化就不删。")}</p>
          {previews.map((preview) => (
            <div className="worktree-manual-preview" key={preview.path}>
              <code>{preview.path}</code>
              <p>
                {!preview.branch
                  ? t("只删目录，它不在任何分支上。")
                  : preview.branchKept
                    ? t("只删目录，主分支 {0} 会留着。", { 0: preview.branch })
                    : t("目录和分支 {0} 一起删掉。", { 0: preview.branch })}
              </p>
              {!preview.merged && preview.total > 0 && (
                <>
                  <strong>{t("还没认出已合入，这些提交会跟着丢掉：")}</strong>
                  <DiscardReview preview={preview} />
                </>
              )}
              {preview.leftovers && (
                <LeftoverReview
                  leftovers={preview.leftovers}
                  confirmed={confirmed}
                  onConfirm={setConfirmed}
                />
              )}
            </div>
          ))}
          <div className="dialog-actions">
            <Button size="sm" disabled={busy} onClick={() => setPreviews(undefined)}>
              {t("取消")}
            </Button>
            <Button
              variant="danger"
              size="sm"
              disabled={blocked || (needsConfirm && !confirmed)}
              onClick={() => void remove()}
            >
              {t("确认删除")}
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
  );
}

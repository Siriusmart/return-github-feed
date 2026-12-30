import { useCallback, useEffect, useRef, useState } from "react";
import type { ManualWorktree, ManualWorktreePreview } from "@superhive/protocol";
import type { LocalAgentsState } from "./local-agents";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { t } from "./i18n";
import { worktreeErrorText } from "./worktree-error";
import { formatRelativeTime } from "./whiteboard";
import {
  CheckoutStatus,
  DiscardReview,
  LeftoverReview,
  useSensitiveConfirm,
} from "./worktree-review";
import { Tooltip } from "./tooltip";

type ManualApi = Pick<
  LocalAgentsState,
  "manualWorktrees" | "manualWorktreePreview" | "removeManualWorktree" | "canManage"
>;

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));
const label = (item: Pick<ManualWorktree, "branch" | "headCommit">) =>
  item.branch ?? t("不在分支上（{0}）", { 0: item.headCommit?.slice(0, 7) ?? "?" });

/** 只有已合入的能多选一起删。没合入的会丢提交，可能是别的 Hive 在用的也要先问一声，都得单独点开看过再删 */
const batchable = (item: ManualWorktree | undefined) =>
  Boolean(item?.removable && item.merged && !item.otherHive);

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
  /** 第一次还没看完。目录多、依赖多的时候要十几秒，不说一声会以为没有 */
  const [looking, setLooking] = useState(true);
  const [selected, setSelected] = useState<string[]>([]);
  const [previews, setPreviews] = useState<ManualWorktreePreview[]>();
  const sensitive = useSensitiveConfirm();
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
          paths.filter((path) => batchable(next.find((item) => item.path === path))),
        );
        setError(undefined);
      } catch (reason) {
        if (current === request.current) setError(errorText(reason));
      } finally {
        if (current === request.current) setLooking(false);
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

  /** batch：多选过来的。列表可能是旧的，预览回来再判断一次，不再是已合入的不放进这一批 */
  const review = async (paths: string[], batch: boolean) => {
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    sensitive.reset();
    const current = request.current;
    try {
      const next: ManualWorktreePreview[] = [];
      for (const path of paths) next.push(await manualWorktreePreview(roomId, path));
      if (current !== request.current) return;
      const kept = batch ? next.filter((item) => item.merged && !item.otherHive) : next;
      const skipped = next.filter((item) => !kept.includes(item));
      // 单独点开的不算进多选，取消后也不会混进下一批
      setSelected(batch ? kept.map((item) => item.path) : []);
      setPreviews(kept.length ? kept : undefined);
      if (skipped.length) {
        await reload(true);
        setError(
          t("这些目录现在不能一起删，没放进这一批。要删就单独点「查看并删除」：{0}", {
            0: skipped.map((item) => item.path).join(t("、")),
          }),
        );
      }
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

  if (looking && !rows.length)
    return (
      <section className="worktree-manual" aria-label={t("不是 Hive 建的目录")}>
        <p role="status">{t("正在看有没有不是 Hive 建的目录…")}</p>
      </section>
    );
  if (!rows.length && !error && !result) return null;
  const blocked = busy || disabled || !api.canManage;
  const merged = rows.filter((item) => batchable(item) && !item.ignored);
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
                disabled={!batchable(item) || blocked || Boolean(previews)}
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
                  {item.otherHive && (
                    <Tooltip content={t("里面有没有那边的任务在跑，这里看不到")}>
                      <span className="warning">{t("可能是别的 Hive 建的")}</span>
                    </Tooltip>
                  )}
                  {item.activeAt && (
                    <span>
                      {t("最近提交或切换分支：{0}", {
                        0: formatRelativeTime(item.activeAt, Date.now()),
                      })}
                    </span>
                  )}
                </div>
                {item.error && (
                  <small role="alert">{worktreeErrorText(item.errorText, item.error)}</small>
                )}
              </div>
            </label>
            {item.removable && api.canManage && (
              <div className="worktree-toolbar worktree-discard">
                <Button
                  size="sm"
                  tone="danger"
                  disabled={blocked || Boolean(previews)}
                  aria-label={`${t("查看并删除")} ${item.path}`}
                  onClick={() => void review([item.path], false)}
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
            onClick={() => void review(selected, true)}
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
                    ? t("只删目录，分支 {0} 会留着：它是主分支，或者有别名指着它。", {
                        0: preview.branch,
                      })
                    : t("目录和分支 {0} 一起删掉。", { 0: preview.branch })}
              </p>
              {preview.otherHive && (
                <p className="worktree-caution">
                  {t(
                    "它带着 Hive 的标记，却不在这个 Hive 的登记里，可能是另一个 Hive 建的。先到那边确认没有任务在用它，再删。",
                  )}
                </p>
              )}
              {!preview.merged && preview.total > 0 && (
                <>
                  <strong>{t("还没认出已合入，这些提交会跟着丢掉：")}</strong>
                  <DiscardReview preview={preview} />
                </>
              )}
              {preview.leftovers && (
                <LeftoverReview
                  leftovers={preview.leftovers}
                  confirmed={sensitive.isConfirmed(preview)}
                  onConfirm={(checked) => sensitive.confirm(preview, checked)}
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
              disabled={blocked || sensitive.pending(previews)}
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

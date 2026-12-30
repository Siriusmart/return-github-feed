import { useCallback, useEffect, useRef, useState } from "react";
import {
  isServerTextKey,
  manualWorktreeListSchema,
  manualWorktreePreviewSchema,
  serverText,
  type ManualWorktree,
  type ManualWorktreeContext,
  type ManualWorktreeList,
  type ManualWorktreePreview,
  type WireServerText,
} from "@superhive/protocol";
import { serverString } from "./server-text";
import type { LocalAgentsState } from "./local-agents";
import { Button } from "./button";
import { Checkbox } from "./checkbox";
import { t } from "./i18n";
import { serverString } from "./server-text";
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

const pathCharacterName = (character: string) =>
  character === " "
    ? t("空格")
    : `U+${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;

// 读屏名称会合并空白。字面方括号也按码点念，避免路径中的 [space] 和空格重名。
const pathLabel = (path: string) =>
  path.replace(/[\s[\]]/g, (character) => `[${pathCharacterName(character)}]`);

/** 标记由 CSS 画出，选中复制时仍是原路径。 */
function ManualPath({ path }: { path: string }) {
  return (
    <code className="worktree-path" dir="ltr" aria-label={pathLabel(path)}>
      {path.split(/(\s)/).map((part, i) =>
        i % 2 ? (
          <Tooltip key={i} content={pathCharacterName(part)}>
            <span data-blank={part === " " ? "␣" : pathCharacterName(part)}>{part}</span>
          </Tooltip>
        ) : (
          part
        ),
      )}
    </code>
  );
}

// 渲染器会把无法翻译的嵌套文案替换为空串。任一层不认识，都应保留完整原文。
function canTranslateBranchNotice(text: WireServerText): boolean {
  return (
    isServerTextKey(text.key) &&
    Object.values(text.params ?? {}).every(
      (value) => typeof value !== "object" || (value !== null && canTranslateBranchNotice(value)),
    )
  );
}

function branchNotice(
  preview: ManualWorktreePreview,
  response: Awaited<ReturnType<ManualApi["removeManualWorktree"]>>,
) {
  const text = response.branchErrorText;
  const reason = text && canTranslateBranchNotice(text) ? serverString(text) : response.branchError;
  // 分支删除后恢复失败也会返回警告，Git 不一定给出具体原因。
  const branch = response.branch ?? preview.branch;
  if (response.branchDeleted && branch && reason !== undefined)
    return t("服务器报告已删除分支 {0}，同时发出警告。{1}", { 0: branch, 1: reason });
  if (reason?.trim()) return reason;
  if (response.branchDeleted === false && preview.branch && !preview.branchKept)
    return t("未能确认分支 {0} 已删除，请核对分支状态。", { 0: preview.branch });
}

function contextChanged(reason: unknown) {
  return (
    !!reason &&
    typeof reason === "object" &&
    "code" in reason &&
    (reason.code === "WORKTREE_CONTEXT_CHANGED" ||
      reason.code === "ROOM_CHANGED" ||
      reason.code === "ROOM_NOT_FOUND")
  );
}

function sameContext(a: ManualWorktreeContext, b: ManualWorktreeContext) {
  return (
    a.roomId === b.roomId &&
    a.roomCreatedAt === b.roomCreatedAt &&
    a.workspace === b.workspace &&
    a.repo === b.repo &&
    a.repositoryId === b.repositoryId
  );
}

/** 只有已合入的能多选一起删。没合入的会丢提交，可能是别的 Hive 在用的也要先问一声，都得单独点开看过再删 */
const batchable = (item: ManualWorktree | undefined) =>
  Boolean(item?.removable && item.merged && !item.otherHive);

/**
 * 仓库里不是 Hive 建的工作树。Hive 不接管、不自动清理，只让房主看过清单后删掉；
 * 每次都先取一遍预览，删的时候 Server 按预览的凭据重新核对。
 */
export function ManualWorktrees({
  roomId,
  roomCreatedAt,
  workspace,
  api,
  version,
  disabled,
}: {
  roomId: string;
  roomCreatedAt: string;
  workspace: string;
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
  const [stopped, setStopped] = useState<"changed" | "incompatible">();
  const pinned = useRef<ManualWorktreeContext>(undefined);
  const opening = useRef<Promise<ManualWorktreeList>>(undefined);
  const request = useRef(0);
  const listing = useRef<number>(undefined);
  const confirmation = useRef<HTMLDivElement>(null);
  const { reset } = sensitive;
  const clearReview = useCallback(() => {
    setPreviews(undefined);
    reset();
  }, [reset]);
  const stop = useCallback(
    (reason: "changed" | "incompatible") => {
      request.current++;
      setStopped(reason);
      setResult(undefined);
      setSelected([]);
      setRows([]);
      clearReview();
    },
    [clearReview],
  );
  const reload = useCallback(
    async (fresh: boolean, poll = false) => {
      // 第一份清单固定仓库。轮询不打断同仓库的确认，也不与取清单的请求并发。
      if (stopped || (poll && (listing.current !== undefined || !pinned.current))) return false;
      const current = poll ? request.current : ++request.current;
      listing.current = current;
      try {
        // 首次响应还没到就点刷新，不能另发一次没有仓库身份的请求抢先确定归属。
        const response = await (pinned.current
          ? manualWorktrees(roomId, {
              roomCreatedAt,
              workspace,
              repositoryId: pinned.current.repositoryId,
              ...(poll ? { checkOnly: true } : { fresh }),
            })
          : (opening.current ??= manualWorktrees(roomId, { roomCreatedAt, workspace, fresh })));
        if (current !== request.current) return false;
        const parsed = manualWorktreeListSchema.safeParse(response);
        if (!parsed.success) {
          stop("incompatible");
          return false;
        }
        const { context, worktrees: next } = parsed.data;
        if (
          context.roomId !== roomId ||
          context.roomCreatedAt !== roomCreatedAt ||
          context.workspace !== workspace ||
          (pinned.current && !sameContext(context, pinned.current))
        ) {
          stop("changed");
          return false;
        }
        if (poll) return true;
        if (!next) {
          stop("incompatible");
          return false;
        }
        pinned.current ??= context;
        setRows(next);
        setSelected((paths) =>
          paths.filter((path) => batchable(next.find((item) => item.path === path))),
        );
        setError(undefined);
        return true;
      } catch (reason) {
        if (current !== request.current) return false;
        if (contextChanged(reason)) stop("changed");
        else if (
          reason &&
          typeof reason === "object" &&
          "status" in reason &&
          reason.status === 404
        )
          stop("incompatible");
        else {
          // 核对失败后，即使先前发出的预览稍后才成功，也不能再弹出确认。
          request.current++;
          clearReview();
          setRows([]);
          setSelected([]);
          setError(errorText(reason));
        }
        return false;
      } finally {
        if (listing.current === current) {
          opening.current = undefined;
          listing.current = undefined;
          setLooking(false);
        }
      }
    },
    [manualWorktrees, roomId, roomCreatedAt, workspace, stopped, stop, clearReview],
  );
  useEffect(() => {
    if (stopped) return;
    clearReview();
    void reload(version > 0);
    const poll = () => {
      if (!document.hidden) void reload(false, true);
    };
    const timer = window.setInterval(poll, 15_000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      request.current++;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [reload, version, stopped, clearReview]);
  useEffect(() => {
    if (previews) confirmation.current?.scrollIntoView?.({ block: "nearest" });
  }, [previews]);

  /** batch：多选过来的。列表可能是旧的，预览回来再判断一次，不再是已合入的不放进这一批 */
  const review = async (paths: string[], batch: boolean) => {
    const context = pinned.current;
    if (!context || stopped) return;
    setBusy(true);
    setResult(undefined);
    setError(undefined);
    sensitive.reset();
    const current = request.current;
    try {
      const next: ManualWorktreePreview[] = [];
      for (const path of paths) {
        const response = await manualWorktreePreview(roomId, path, context);
        if (current !== request.current) return;
        const parsed = manualWorktreePreviewSchema.safeParse(response);
        if (!parsed.success) return stop("incompatible");
        if (parsed.data.path !== path || !sameContext(parsed.data.context, context))
          return stop("changed");
        next.push(parsed.data);
      }
      const kept = batch ? next.filter((item) => item.merged && !item.otherHive) : next;
      const skipped = next.filter((item) => !kept.includes(item));
      // 单独点开的不算进多选，取消后也不会混进下一批
      setSelected(batch ? kept.map((item) => item.path) : []);
      setPreviews(kept.length ? kept : undefined);
      if (skipped.length) {
        if (!(await reload(true))) return;
        setError(
          t("这些目录现在不能一起删，没放进这一批。要删就单独点「查看并删除」：{0}", {
            0: skipped.map((item) => item.path).join(t("、")),
          }),
        );
      }
    } catch (reason) {
      if (current !== request.current) return;
      if (contextChanged(reason)) return stop("changed");
      clearReview();
      if (await reload(true)) setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    if (!previews || stopped) return;
    const current = request.current;
    setBusy(true);
    const details: string[] = [];
    let removed = 0;
    for (const preview of previews) {
      if (current !== request.current) break;
      try {
        const response = await removeManualWorktree(roomId, preview);
        removed++;
        const notice = branchNotice(preview, response);
        if (notice) details.push(t("{0}：{1}", { 0: preview.path, 1: notice }));
      } catch (reason) {
        const message = errorText(reason);
        details.push(
          message.startsWith(`${preview.path} `)
            ? message
            : t("{0}：{1}", { 0: preview.path, 1: message }),
        );
        if (contextChanged(reason)) {
          stop("changed");
          break;
        }
      }
    }
    clearReview();
    setSelected([]);
    if (current === request.current) await reload(true);
    setResult(
      [
        t("已删除 {0} 个目录，保留 {1} 个。", { 0: removed, 1: previews.length - removed }),
        ...details,
      ].join("\n"),
    );
    setBusy(false);
  };

  if (stopped)
    return (
      <section className="worktree-manual" aria-label={t("不是 Hive 建的目录")}>
        <p role="alert" className="room-dialog-error">
          {stopped === "changed"
            ? serverString(serverText("error.worktree.manualContextChanged"))
            : t(
                "当前版本无法核对仓库，已停用手工目录操作。请将 Hive Server 和客户端更新到同一版本，刷新整个页面后重新打开「管理任务目录」。",
              )}
        </p>
        {result && (
          <p role="status" className="worktree-result">
            {result}
          </p>
        )}
      </section>
    );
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
                aria-label={`${t("选择目录")} ${pathLabel(item.path)}`}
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
                <ManualPath path={item.path} />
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
                  <small role="alert">{serverString(item.errorText, item.error)}</small>
                )}
              </div>
            </label>
            {item.removable && api.canManage && (
              <div className="worktree-toolbar worktree-discard">
                <Button
                  size="sm"
                  tone="danger"
                  disabled={blocked || Boolean(previews)}
                  aria-label={`${t("查看并删除")} ${pathLabel(item.path)}`}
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
          <div>
            <strong>{t("仓库主目录")}</strong>
            <ManualPath path={previews[0].context.repo} />
          </div>
          <p>{t("Hive 会逐个核对并删除目录。如果某个目录的情况与预览不一致，就跳过该目录。")}</p>
          {previews.map((preview) => (
            <div className="worktree-manual-preview" key={preview.path}>
              <ManualPath path={preview.path} />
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
            <Button size="sm" disabled={busy} onClick={clearReview}>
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

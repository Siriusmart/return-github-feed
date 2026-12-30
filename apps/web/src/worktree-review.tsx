import type {
  WorktreeDiscardPreview,
  WorktreeLeftovers,
  WorktreeStatus,
  WorktreeUnmatched,
} from "@superhive/protocol";
import { useCallback, useState } from "react";
import { Checkbox } from "./checkbox";
import { t } from "./i18n";
import { formatBytes } from "./workspace-diff";
import { worktreeOperationLabel } from "./worktree-switcher";
import { Tooltip } from "./tooltip";

/** 合入、改动、残留这几项状态，Hive 登记的和手工建的目录说法一致 */
export function CheckoutStatus({
  item,
}: {
  item: Pick<
    WorktreeStatus,
    "merged" | "unpushed" | "operation" | "dirty" | "untracked" | "hidden" | "ignored"
  >;
}) {
  return (
    <>
      <span className={item.merged ? "passed" : ""}>
        {!item.merged
          ? t("尚未合入")
          : item.unpushed
            ? t("已合入本机主分支，还没推送")
            : t("已合入")}
      </span>
      {item.operation && (
        <Tooltip content={t("做完或放弃以后才能清理")}>
          <span className="warning">{worktreeOperationLabel(item.operation)}</span>
        </Tooltip>
      )}
      {item.hidden ? (
        <Tooltip
          content={t("文件标记了 assume-unchanged 或 skip-worktree，git status 看不到这些改动")}
        >
          <span className="warning">{t("有被 Git 隐藏的改动")}</span>
        </Tooltip>
      ) : (
        <span>{item.dirty || item.untracked ? t("有未提交文件") : t("工作区干净")}</span>
      )}
      {item.ignored && <span className="warning">{t("留有没提交的本地文件")}</span>}
    </>
  );
}

type ReviewedList = { path: string; leftovers?: WorktreeLeftovers | undefined };

/**
 * 哪些目录的本地配置、密钥已经勾过「不要了」。按目录和清单分别记：勾了一个不算勾了别的，
 * 清单变了也要重新勾
 */
export function useSensitiveConfirm() {
  const [confirmed, setConfirmed] = useState<ReadonlySet<string>>(new Set());
  const keyOf = ({ path, leftovers }: ReviewedList) => `${path}\0${leftovers?.confirmation}`;
  return {
    isConfirmed: (list: ReviewedList) => confirmed.has(keyOf(list)),
    /** 还有没勾的就不能删 */
    pending: (lists: ReviewedList[]) =>
      lists.some((list) => list.leftovers?.sensitive.length && !confirmed.has(keyOf(list))),
    confirm: (list: ReviewedList, checked: boolean) =>
      setConfirmed((current) => {
        const next = new Set(current);
        if (checked) next.add(keyOf(list));
        else next.delete(keyOf(list));
        return next;
      }),
    reset: useCallback(() => setConfirmed(new Set()), []),
  };
}

/** 会随目录一起删掉的文件。像密钥、本地配置的单独放在最前面，勾过才能删 */
export function LeftoverReview({
  leftovers,
  confirmed,
  onConfirm,
}: {
  leftovers: WorktreeLeftovers;
  confirmed: boolean;
  onConfirm: (confirmed: boolean) => void;
}) {
  return (
    <div className="worktree-leftovers">
      {leftovers.sensitive.length > 0 && (
        <div className="worktree-sensitive">
          <strong>{t("请单独确认这些本地配置、密钥、数据库或日志。")}</strong>
          <ul>
            {leftovers.sensitive.map((file) => (
              <li key={file}>
                <code>{file}</code>
              </li>
            ))}
          </ul>
          {leftovers.sensitiveOmitted > 0 && (
            <small>{t("还有 {0} 个没列出。", { 0: leftovers.sensitiveOmitted })}</small>
          )}
          <label>
            <Checkbox checked={confirmed} onChange={(event) => onConfirm(event.target.checked)} />
            {t("这些文件我确认不要了")}
          </label>
        </div>
      )}
      <span>
        {t("以下 {0} 个文件会随目录一起删除，共 {1}。", {
          0: leftovers.files,
          1: formatBytes(leftovers.bytes),
        })}
      </span>
      <ul>
        {leftovers.items.map((item) => (
          <li key={item.path}>
            <code>{item.path}</code>{" "}
            <small>
              {item.path.endsWith("/")
                ? t("{0} 个文件，{1}", { 0: item.files, 1: formatBytes(item.bytes) })
                : formatBytes(item.bytes)}
            </small>
          </li>
        ))}
      </ul>
      {leftovers.omitted > 0 && <small>{t("还有 {0} 项没列出。", { 0: leftovers.omitted })}</small>}
    </div>
  );
}

function UnmatchedNote({ unmatched }: { unmatched: WorktreeUnmatched | undefined }) {
  if (!unmatched) return <p>{t("没能逐行核对，请自己确认内容已经在主分支上。")}</p>;
  if (!unmatched.total)
    return (
      <p className="worktree-caution">
        {t("与 {0} 逐行比较，未发现缺失的行。已经撤回的改动也可能得到这个结果，请核对提交记录。", {
          0: unmatched.target,
        })}
      </p>
    );
  return (
    <div className="worktree-unmatched">
      <strong>
        {t("逐行核对：有 {0} 处改动在 {1} 上找不到。", { 0: unmatched.total, 1: unmatched.target })}
      </strong>
      <ul>
        {unmatched.files.map((file) => (
          <li key={file.path}>
            <code>{file.path}</code> <small>{t("{0} 处", { 0: file.lines })}</small>
          </li>
        ))}
      </ul>
      {unmatched.omitted > 0 && (
        <small>{t("还有 {0} 个文件没列出。", { 0: unmatched.omitted })}</small>
      )}
    </div>
  );
}

/** 没合入的分支删掉会丢什么：主分支上没有的提交，和逐行核对的结果 */
export function DiscardReview({
  preview,
}: {
  preview: Pick<
    WorktreeDiscardPreview,
    "commits" | "total" | "equivalent" | "unmatched" | "noNetChanges" | "unverified" | "unproven"
  >;
}) {
  const equivalent = preview.equivalent ?? 0;
  const omitted = preview.total - equivalent - preview.commits.length;
  return (
    <>
      {preview.noNetChanges ? (
        <p className="worktree-caution">
          {t("与 {0} 的共同祖先相比，待核对的文件没有净变化。请检查下列提交，改动可能已被撤回。", {
            0: preview.noNetChanges,
          })}
        </p>
      ) : (
        (!preview.unproven || !!preview.unmatched?.total) && (
          <UnmatchedNote unmatched={preview.unmatched} />
        )
      )}
      {preview.unverified && (
        <p className="worktree-caution">
          {t("没能逐个核对这些提交。下方列出可见历史中可能丢失的提交，删除前请先确认历史完整。")}
        </p>
      )}
      {preview.unproven && (
        <p className="worktree-caution">
          {t(
            "没发现缺哪个提交，但证明不了整条分支都合进去了。改动可能从未同时出现过，后来又变了，或因交叉合并而无法区分。",
          )}
        </p>
      )}
      <ul className="worktree-discard-commits">
        {preview.commits.map((commit) => (
          <li key={commit.hash}>
            <code>{commit.hash.slice(0, 7)}</code> {commit.subject}
          </li>
        ))}
      </ul>
      {omitted > 0 && <small>{t("还有 {0} 个提交没列出。", { 0: omitted })}</small>}
      {equivalent > 0 && !preview.unproven && (
        <small>
          {t("另有 {0} 个提交没列：它们的改动在主分支上有一模一样的。", { 0: equivalent })}
        </small>
      )}
    </>
  );
}

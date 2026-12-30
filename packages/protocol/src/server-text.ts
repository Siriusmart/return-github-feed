import { z } from "zod";
import { hardcodedPlurals, isEnglishSingular } from "./plural.js";

/**
 * 服务端发给人看的文字（错误提示、调用状态说明、代发的系统消息）的唯一来源。
 *
 * 服务端只发 `{ key, params }`，网页、IM 按各自的语言用 renderServerText 渲染；
 * 原有的中文字段（error / detail / content）照旧一起发，给旧客户端和 Agent 看。
 * 占位符写作 {name}；参数值也可以是另一段 ServerText（例如状态名、原因），渲染时按同一语言展开。
 * 用户原文（消息正文、问题、任务说明）只作为参数原样带上，不翻译。
 *
 * 英文用语见 docs/development.md 的「界面用语」：room、agent、owner、guest、task、turn、
 * topic、whiteboard、schedule、approval、steer、lead agent。按钮动词开头，句首大写（sentence case）。
 */
export type ServerLocale = "zh-CN" | "en";

/** 英文单复数：按参数的数量选（one=1 条，other=其余），中文不分 */
export type PluralTemplate = { one: string; other: string };
/**
 * 一条文案。en 可以按数量分单复数，默认看参数 count，plural 指定别的参数（如 turns）。
 * 别逐条写 if：数量相关的英文都写成 { one, other }。
 */
export type ServerTextEntry = { zh: string; en: string | PluralTemplate; plural?: string };
type Entry = ServerTextEntry;

export const serverTexts = {
  "todo.handoff": {
    zh: "请处理待办：{title}",
    en: "Please handle this to-do: {title}",
  },
  "error.todo.notFound": {
    zh: "这个房间里没有所选待办。",
    en: "The selected to-do was not found in this room.",
  },
  "error.todo.assignee": {
    zh: "负责人必须是这个房间的成员。",
    en: "The assignee must be a member of this room.",
  },
  "error.todo.limit": {
    zh: "房间待办已达上限，请先删除不再需要的事项。",
    en: "This room reached its to-do limit. Delete items you no longer need first.",
  },
  "error.todo.completed": {
    zh: "已完成的待办不能交给 Agent，请先重新打开。",
    en: "Reopen the completed to-do before handing it to an agent.",
  },
  "error.todo.conflict": {
    zh: "负责人已变更，请取消后重新选择。",
    en: "The assignee changed. Cancel and select an agent again.",
  },
  "error.whiteboard.conflict": {
    zh: "白板事项已变化，请刷新后重新选择。",
    en: "The whiteboard items changed. Refresh and select them again.",
  },
  "error.whiteboard.protected": {
    zh: "仍有工作区占用的事项不能归档或删除。",
    en: "Items that still hold a worktree claim cannot be archived or deleted.",
  },
  "error.whiteboard.notFound": {
    zh: "这个房间里没有所选白板事项。",
    en: "The selected whiteboard item was not found in this room.",
  },
  "error.plugin.approvalChanged": {
    zh: "插件或授权已更改，请刷新后重新核对权限。",
    en: "The plugin or its access changed. Refresh and review the permissions again.",
  },
  "error.plugin.approvalMissing": {
    zh: "请刷新网页或更新客户端，重新核对插件权限后再批准。",
    en: "Reload the page or update the client, then review the plugin permissions before approving.",
  },
  "error.workspaceFiles.notConfigured": {
    zh: "这个房间还没有设工作区。",
    en: "This room has no workspace yet.",
  },
  "error.workspaceFiles.missing": {
    zh: "工作区目录不存在或无法访问。",
    en: "The workspace folder doesn't exist or can't be accessed.",
  },
  "error.workspaceFiles.guestsDisabled": {
    zh: "房主没有开放工作区文件查看。",
    en: "The owner hasn't allowed viewing workspace files.",
  },
  "error.workspaceFiles.sourceNotFound": {
    zh: "找不到这个工作区或 worktree，可能已被清理。",
    en: "That workspace or worktree wasn't found. It may have been cleaned up.",
  },
  "error.workspaceFiles.pathInvalid": {
    zh: "路径无效，只能查看工作区里的文件。",
    en: "Invalid path. Only files inside the workspace can be viewed.",
  },
  "error.workspaceFiles.pathOutside": {
    zh: "这个链接指向工作区外面，不能查看。",
    en: "This link points outside the workspace and can't be viewed.",
  },
  "error.workspaceFiles.notFound": {
    zh: "文件或目录不存在，可能刚被改动。",
    en: "The file or folder doesn't exist. It may have just changed.",
  },
  "error.workspaceFiles.notGit": {
    zh: "工作区不是 Git 仓库。",
    en: "The workspace isn't a Git repository.",
  },
  "error.workspaceFiles.refNotFound": {
    zh: "找不到这个提交或分支。",
    en: "That commit or branch wasn't found.",
  },
  "error.workspaceFiles.tooLarge": {
    zh: "内容太多，无法显示。",
    en: "Too much content to show.",
  },
  "error.workspaceFiles.timeout": {
    zh: "Git 响应超时，稍后再试。",
    en: "Git took too long. Try again later.",
  },
  "error.workspaceFiles.failed": {
    zh: "读取工作区失败：{reason}",
    en: "Couldn't read the workspace: {reason}",
  },
  "error.workspaceFiles.linkExpired": {
    zh: "预览链接已过期或无效，请重新打开文件。",
    en: "This preview link expired or is invalid. Open the file again.",
  },
  "error.workspaceFiles.revealRequired": {
    zh: "这个文件可能含有密钥，确认显示后才能查看。",
    en: "This file may contain secrets. Confirm before viewing it.",
  },
  "error.workspaceFiles.revealOwnerOnly": {
    zh: "只有房主可以查看疑似密钥文件的内容。",
    en: "Only the owner can view files that may contain secrets.",
  },
  "action.worktree": { zh: "管理工作区", en: "Manage worktrees" },
  "error.worktree.localOnly": {
    zh: "只有本机房主的可写 Agent 能管理工作区；访客、远端和只读 Agent 不行。",
    en: "Only a writable local owner agent can manage worktrees; guest, remote and read-only agents cannot.",
  },
  "error.worktree.repository": {
    zh: "房间工作区必须是本机非裸 Git 仓库：{reason}",
    en: "The room workspace must be a local, non-bare Git repository: {reason}",
  },
  "error.worktree.invalidRef": {
    zh: "分支或基线不合法：{ref}",
    en: "Invalid branch or base: {ref}",
  },
  "error.worktree.conflict": {
    zh: "工作区或分支已存在，不能接管：{path}",
    en: "The worktree or branch already exists and cannot be adopted: {path}",
  },
  "error.worktree.claim": {
    zh: "分支 {branch} 已由 {agent} 占用（{key}）。",
    en: "Branch {branch} is claimed by {agent} ({key}).",
  },
  "error.worktree.guestOthers": {
    zh: "{path} 不是这位访客发起的任务开的任务目录：访客发起的任务只能删自己任务开的目录，房主和别人的目录不能动。",
    en: "{path} wasn't created for a task this guest started. Tasks started by a guest can only remove the guest's own task workspaces, not the owner's or anyone else's.",
  },
  "error.worktree.unregistered": {
    zh: "只能清理 Hive 登记的工作区：{path}",
    en: "Only Hive-registered worktrees can be removed: {path}",
  },
  "error.worktree.identity": {
    zh: "工作区路径、仓库或分支已改变，拒绝清理：{path}",
    en: "The worktree path, repository or branch changed; refusing removal: {path}",
  },
  "error.worktree.branchChanged": {
    zh: "任务目录 {path} 登记的分支是 {branch}，现在却在 {current}：不能在里面开工。房主可以在任务目录面板（顶栏分支下拉 →「管理任务目录」）里「切回登记分支」或「按当前分支重新登记」；要做新的工作请用 hive_worktree_create 以新 slug 另建任务目录，不要在已登记的任务目录里换分支。",
    en: 'Task workspace {path} is registered on {branch} but is now on {current}, so no work can start in it. The owner can "Switch back to the registered branch" or "Re-register on the current branch" in the task directories panel (branch dropdown in the top bar → "Manage task directories"); for new work create another task workspace with a new slug via hive_worktree_create instead of switching branches inside a registered one.',
  },
  "error.worktree.detached": {
    zh: "任务目录 {path} 处于 detached HEAD，不在登记的分支 {branch} 上：不能在里面开工，在里面切回 {branch} 后再试。",
    en: "Task workspace {path} is on a detached HEAD instead of its registered branch {branch}, so no work can start in it; switch it back to {branch} and retry.",
  },
  "error.worktree.missingDirectory": {
    zh: "任务目录 {path} 不在了或已不是目录，但登记的分支 {branch} 还在：不能在里面开工，也不会自动清理，请房主核对。",
    en: "Task workspace {path} is gone or no longer a directory, but its registered branch {branch} still exists. No work can start in it and it won't be cleaned up automatically; the owner needs to check it.",
  },
  "error.worktree.replaced": {
    zh: "任务目录 {path} 被换成了链接或别的路径，和登记的不是同一个目录：不能在里面开工。",
    en: "Task workspace {path} was replaced by a link or another path and is not the registered directory, so no work can start in it.",
  },
  "error.worktree.unverifiedMarker": {
    zh: "无法核实任务目录 {path} 的工作树标记，已暂停使用和清理。请房主在顶栏分支下拉菜单的「管理任务目录」中核对。",
    en: 'Hive could not verify the worktree marker for {path}. Work and cleanup are paused for this directory. The owner can check it under "Manage task directories" in the branch dropdown in the top bar.',
  },
  "error.worktree.reviewLegacy": {
    zh: "旧版登记的任务目录 {path} 需要重新确认。请房主在顶栏分支下拉菜单中打开「管理任务目录」，刷新列表并核对路径和分支后再操作。",
    en: 'This directory was registered by an earlier version. The owner must open "Manage task directories" from the branch dropdown, refresh the list and verify the path and branch for {path} before proceeding.',
  },
  "error.worktree.notCheckout": {
    zh: "任务目录 {path} 已不在仓库的 git worktree 列表里：不能在里面开工。",
    en: "Task workspace {path} is no longer listed by git worktree in the repository, so no work can start in it.",
  },
  "error.worktree.otherRepository": {
    zh: "任务目录 {path} 现在属于另一个 Git 仓库，和登记的不同：不能在里面开工。",
    en: "Task workspace {path} now belongs to a different Git repository than the registered one, so no work can start in it.",
  },
  "error.worktree.locked": {
    zh: "任务目录 {path} 被 git worktree lock 锁住了：解锁后再试。",
    en: "Task workspace {path} is locked with git worktree lock; unlock it and retry.",
  },
  "error.worktree.reuseSwitched": {
    zh: "slug {slug} 的任务目录 {path} 已被切到分支 {current}（登记的是 {branch}），不能复用。换一件事请用新的 slug 建新任务目录；要接着原任务线，请房主在任务目录面板（顶栏分支下拉 →「管理任务目录」）里「切回登记分支」或「按当前分支重新登记」。",
    en: 'The task workspace {path} for slug {slug} was switched to {current} (registered: {branch}) and cannot be reused. For a different task create a new task workspace with a new slug; to continue the original line, ask the owner to "Switch back to the registered branch" or "Re-register on the current branch" in the task directories panel (branch dropdown in the top bar → "Manage task directories").',
  },
  "error.worktree.notSwitched": {
    zh: "任务目录 {path} 没有被换分支，不需要处理。",
    en: "Task workspace {path} hasn't been switched to another branch; nothing to fix.",
  },
  "error.worktree.repairBusy": {
    zh: "任务目录 {path} 还有 {count} 个任务在用：等这些任务结束后再处理。",
    en: {
      one: "Task workspace {path} is still used by {count} task; wait until it finishes.",
      other: "Task workspace {path} is still used by {count} tasks; wait until they finish.",
    },
  },
  "error.worktree.restoreDirty": {
    zh: "任务目录 {path} 有未提交或未跟踪的文件，不能切回 {branch}：先提交或移走这些改动，或者改用「按当前分支重新登记」。",
    en: 'Task workspace {path} has uncommitted or untracked files, so it can\'t switch back to {branch}. Commit or move them first, or use "Re-register on the current branch" instead.',
  },
  "error.worktree.restoreBranchGone": {
    zh: "登记的分支 {branch} 已不存在或正被别的目录使用，不能切回；可以改用「按当前分支重新登记」。",
    en: 'The registered branch {branch} no longer exists or is checked out elsewhere, so it can\'t be restored; use "Re-register on the current branch" instead.',
  },
  "error.worktree.adoptTaken": {
    zh: "分支 {branch} 已被另一条任务线登记或占用，不能按它重新登记任务目录 {path}。",
    en: "Branch {branch} is already registered or claimed by another task line, so task workspace {path} can't be re-registered on it.",
  },
  "worktree.branchSwitched": {
    zh: "分支已被切换：登记 {registered}，当前 {current}（{path}）。房主可在任务目录面板（顶栏分支下拉 →「管理任务目录」）里切回登记分支或按当前分支重新登记；处理前不会沿用、也不会自动清理这个目录。",
    en: 'Branch switched: registered {registered}, now {current} ({path}). The owner can switch it back or re-register it on the current branch in the task directories panel (branch dropdown in the top bar → "Manage task directories"); until then it won\'t be reused or cleaned up automatically.',
  },
  "worktree.focusDropped": {
    zh: "{agent} 上次用的任务目录 {path} 不能再用（{reason}），这次的任务没有沿用它。",
    en: "{agent}'s last task workspace {path} can no longer be used ({reason}); this task did not reuse it.",
  },
  "worktree.focusCleaned": {
    zh: "已被清理；这次是新派的任务，不是那件活的续跑",
    en: "it was cleaned up; this is a newly assigned task, not a continuation of that one",
  },
  "error.worktree.unfinished": {
    zh: "任务目录 {path} 上次建立或清理没有完成，暂时无法在里面开工。只有开启自动清理、能核实上次清理记录并再次通过检查时，后台才会继续清理。房主可在顶栏分支下拉 →「管理任务目录」里核对。",
    en: 'Task workspace {path} was left half-created or half-removed, so work cannot start in it. Background cleanup resumes only when automatic cleanup is on, the previous removal is verified and all checks pass again. The owner can review it in the branch dropdown → "Manage task directories".',
  },
  "worktree.removalResumed": {
    zh: "上次没清理完的任务目录 {path} 已接着清理掉。",
    en: "Finished removing task workspace {path}, which a previous cleanup left half-removed.",
  },
  "worktree.removalResumeFailed": {
    zh: "上次没清理完的任务目录 {path} 这次还是没删掉（{reason}），下次扫描再试。",
    en: "Still couldn't finish removing the half-removed task workspace {path} ({reason}); will retry on the next scan.",
  },
  "error.worktree.rebaseInProgress": {
    zh: "任务目录 {path} 正在变基，不能清理：先在里面完成（git rebase --continue）或放弃（git rebase --abort）变基再清理。",
    en: "Task workspace {path} is in the middle of a rebase and can't be removed; finish it (git rebase --continue) or abort it (git rebase --abort) first.",
  },
  "error.worktree.amInProgress": {
    zh: "任务目录 {path} 正在应用补丁（git am），不能清理：先在里面完成（git am --continue）或放弃（git am --abort）再清理。",
    en: "Task workspace {path} is in the middle of git am and can't be removed; finish it (git am --continue) or abort it (git am --abort) first.",
  },
  "error.worktree.bisectInProgress": {
    zh: "任务目录 {path} 正在二分查找（git bisect），不能清理：先在里面结束二分（git bisect reset）再清理。",
    en: "Task workspace {path} is in the middle of git bisect and can't be removed; end it (git bisect reset) first.",
  },
  "error.worktree.unsafe": {
    zh: "工作区不能清理：有改动、未跟踪/忽略文件、尚未合入或仍有任务占用。{path}",
    en: "Cannot remove this worktree: changes, untracked/ignored files, unmerged work or active tasks remain. {path}",
  },
  "error.worktree.shallowBoundary": {
    zh: "已保留 {path}。Git 读取浅克隆历史需要经过这个工作树或它的登记目录，或者无法核实这条路径。请先检查仓库的 shallow 文件，再刷新列表。",
    en: "Kept {path}. Git needs this worktree or its registration directory to read the shallow history, or the path could not be verified. Check the repository’s shallow file and refresh the list.",
  },
  "error.worktree.branchShallowBoundary": {
    zh: "目录已清理，分支 {branch} 已保留。删除分支可能导致 Git 无法读取浅克隆历史。",
    en: "The checkout was removed. Branch {branch} was kept because deleting it could prevent Git from reading the shallow history.",
  },
  "error.worktree.submodules": {
    zh: "没有清理：目录里有初始化过的子模块，Git 不允许直接移除。子模块里可能有还没推送的提交，Hive 不会强制删除，请先自己核对。{path}",
    en: "Not removed: this directory contains initialized submodules, and Git refuses to remove it. They may hold commits that were never pushed, so Hive does not force the removal. Please check them yourself first. {path}",
  },
  "error.worktree.leftoversChanged": {
    zh: "没有删除：你看过清单之后，目录里的残留文件有变化。请刷新后重新核对清单再确认。",
    en: "Nothing was removed: the leftover files changed after you reviewed the list. Refresh, review the list again and confirm.",
  },
  "error.worktree.leftoverRepository": {
    zh: "不能一起删：{path} 是另一个 Git 仓库，里面可能有还没推送的提交。请先自己核对、移走它。",
    en: "Can't remove this together: {path} is another Git repository and may hold commits that were never pushed. Please check it and move it away first.",
  },
  "error.worktree.leftoverTooMany": {
    zh: "不能一起删：{path} 里的文件太多，没法逐个核对。请先自己清掉它。",
    en: "Can't remove this together: {path} contains too many files to check one by one. Please clear it yourself first.",
  },
  "error.worktree.leftoverChanging": {
    zh: "没有列出清单：核对的时候 {path} 又变了，可能还在打包、安装或者有程序在写。请等它停下来，再重新打开。",
    en: "No list this time: {path} changed while it was being checked. A build, an install or another program may still be writing there. Wait for it to finish, then open this again.",
  },
  "error.worktree.removalStopped": {
    zh: "删到一半停下了：核对之后 {path} 又有变化，已留下。之前删掉的只有依赖、构建产物、截图和你确认过的文件；这个目录还要用的话，重新安装依赖、构建一遍就行。请先看一眼它，再重新核对、清理。",
    en: "Stopped part-way: {path} appeared or changed after the check, so it was kept. Only dependencies, build output, screenshots and files you confirmed had been removed by then; reinstall and rebuild if you still need this directory. Look at it first, then review and clean up again.",
  },
  "error.worktree.removalInterrupted": {
    zh: "清理停下了，目录和分支都还在：清理途中这个目录又被用上了，或者它、主分支、清理设置有变化。里面的依赖和构建产物可能已经删掉，要用时重新安装、构建。{path}",
    en: "Cleanup stopped, and the directory and its branch are still there: it came into use, or it, the main branch or the cleanup settings changed meanwhile. Its dependencies and build output may already be gone; reinstall and rebuild if you need them. {path}",
  },
  "error.worktree.manualGone": {
    zh: "找不到这个工作树，可能已经删掉了，或者已经由 Hive 登记。请刷新列表。{path}",
    en: "This worktree wasn't found. It may have been removed, or Hive may have registered it. Refresh the list. {path}",
  },
  "error.worktree.manualContextChanged": {
    zh: "无法核对原房间、工作区或仓库，已停用手工目录操作。请刷新整个页面，核对工作区后从顶栏分支菜单重新打开「管理任务目录」。如果当前工作区是关联工作树，且 Git 未明确指定主目录，请在使用仓库主目录的房间里打开。",
    en: "The original room, workspace or repository could not be verified. Manual worktree actions are disabled. Reload the page, check the workspace and reopen Manage task directories from the branch menu in the header. If this is a linked worktree and Git has no explicit main checkout path, open the panel in a room that uses the main checkout.",
  },
  "error.worktree.onProtectedBranch": {
    zh: "这个目录停在主分支 {branch}（或主分支的别名）上，不会清理。要清理，先在目录里切回任务分支。",
    en: "This directory is on the main branch {branch} or an alias of it, so it won't be cleaned up. Switch it back to a task branch first.",
  },
  "error.worktree.registerProtected": {
    zh: "{branch} 是主分支或它的别名，不能登记成任务分支：任务分支合入后会跟着目录一起删。请换一条分支。",
    en: "{branch} is the main branch or an alias of it and can't be registered as a task branch, because task branches are deleted with their directory after merging. Use another branch.",
  },
  "error.worktree.branchProtected": {
    zh: "目录已清理。{branch} 是主分支，或者有别名指着它，已保留。",
    en: "The checkout was removed. {branch} is the main branch or has an alias pointing at it, so it was kept.",
  },
  "error.worktree.manualUnsafe": {
    zh: "{path} 未删除。这个目录里有没提交的改动或文件、被 Git 锁住，或者正用作房间或 Agent 的工作目录。",
    en: "{path} was not removed. It has uncommitted changes or files, is locked by Git, or is the working directory of a room or an agent.",
  },
  "error.worktree.manualChanged": {
    zh: "{path} 未删除。你看过清单之后，这个目录、它的分支或主分支有变化。请刷新后重新核对再确认。",
    en: "{path} was not removed. This directory, its branch or the main branch changed after you reviewed it. Refresh the list and review this directory again before confirming.",
  },
  "error.worktree.branchDeleteFailed": {
    zh: "目录已清理，Hive 未能删除分支 {branch}。{reason}",
    en: "The directory was removed, but Hive couldn't delete branch {branch}. {reason}",
  },
  "error.worktree.branchStateUnknown": {
    zh: "目录已清理，但无法确认分支 {branch} 是否已删除。请核对分支状态。",
    en: "The directory was removed. Hive couldn't confirm whether branch {branch} was deleted. Check its status.",
  },
  "worktree.manualRemoved": {
    zh: "{by} 删除了不是 Hive 建的工作树 {path}（分支 {branch}，最后提交 {commit}）",
    en: "{by} removed the worktree {path}, which Hive didn't create (branch {branch}, last commit {commit})",
  },
  "worktree.removed": {
    zh: "已清理任务目录 {path}，分支 {branch} 一起删了（最后提交 {commit}），残留文件 {files} 个",
    en: "Cleaned up task workspace {path} together with branch {branch} (last commit {commit}); leftover files: {files}",
  },
  "worktree.removedKeptBranch": {
    zh: "已清理任务目录 {path}，分支 {branch} 保留（最后提交 {commit}），残留文件 {files} 个",
    en: "Cleaned up task workspace {path} and kept branch {branch} (last commit {commit}); leftover files: {files}",
  },
  "error.worktree.targetBusy": {
    zh: "没有清理：主分支 {branch} 正被别的 Git 操作占用，或刚刚有变化，目录和分支都没动。通常稍后就好；如果一直这样，多半是主仓库里留下了没清掉的 Git 锁文件。{path}",
    en: "Not removed: the main branch {branch} is in use by another Git operation or has just changed. The directory and branch are untouched. This usually clears up on its own; if it keeps happening, the main repository probably has a leftover Git lock file. {path}",
  },
  "worktree.focusOtherOwner": {
    zh: "它是 {owner} 发起的任务建的，这次的任务由 {requester} 发起；任务目录只沿用给同一位发起人的任务，{owner} 之后的任务照常沿用它",
    en: "it was created for a task started by {owner}, while this task was started by {requester}; a task workspace is only reused for tasks from the same person, and {owner}'s later tasks still use it",
  },
  "error.worktree.otherTask": {
    zh: "任务目录 {path} 是 {owner} 发起的任务建的（{agent}，房间 {room}），这次的任务由 {requester} 发起：不能在里面开工。",
    en: "Task workspace {path} was created for a task started by {owner} ({agent}, room {room}); this task was started by {requester}, so no work can start in it.",
  },
  "error.worktree.vanishedInUse": {
    zh: "任务目录 {path} 和它的分支都已不在，但还有别的任务登记在它上面：这次不能在里面开工，等那些任务结束后再试。",
    en: "Task workspace {path} and its branch are gone, but other tasks are still registered on it, so no work can start in it; retry after they finish.",
  },
  "error.worktree.mismatch": {
    zh: "任务目录 {path} 和登记的对不上（目录、仓库或分支变了，或登记已经不在）：不能在里面开工，请房主在任务目录面板（顶栏分支下拉 →「管理任务目录」）里核对。",
    en: 'Task workspace {path} no longer matches its registration (its directory, repository or branch changed, or the registration is gone), so no work can start in it; the owner needs to check it in the task directories panel (branch dropdown in the top bar → "Manage task directories").',
  },
  "error.worktree.discardUnsafe": {
    zh: "不能丢弃这个任务目录：已合入的请用普通清理；有改动、未跟踪/忽略文件、任务占用，或分支在你确认后又有了新提交，都不删。{path}",
    en: "Cannot discard this worktree: use normal cleanup if it is merged; it is kept when it has changes, untracked/ignored files, active tasks, or new commits since you confirmed. {path}",
  },
  "error.worktree.discardChanged": {
    zh: "没有丢弃：你确认之后，要丢弃的提交有变化、主分支正被改动，或者上次丢弃没有完成。请刷新后重新点「丢弃并删除」，核对提交再确认。{path}",
    en: 'Nothing was discarded: since you confirmed, the commits to discard changed, the main branch was being updated, or an earlier discard did not finish. Refresh, choose "Discard and delete" again and review the commits. {path}',
  },
  "worktree.discarded": {
    zh: "{by} 丢弃并删除了未合入的任务目录 {path}（分支 {branch}，丢弃 {count} 个提交）",
    en: {
      one: "{by} discarded the unmerged worktree {path} (branch {branch}, {count} commit dropped)",
      other:
        "{by} discarded the unmerged worktree {path} (branch {branch}, {count} commits dropped)",
    },
  },
  "error.sandbox.disabled": {
    zh: "沙箱预览模式下不能这样做：它会动到真实仓库、本机进程或外部服务。",
    en: "Not available in sandbox preview: it would touch real repositories, local processes or external services.",
  },
  "error.worktree.operation": {
    zh: "工作区操作失败，未强制删除：{reason}",
    en: "Worktree operation failed; nothing was forcibly deleted: {reason}",
  },
  "error.worktree.lookupTimeout": {
    zh: "{seconds} 秒内没查完任务目录（git 太慢，或在排队等这个仓库别的任务目录操作），稍后再试",
    en: "Could not check the task workspace within {seconds}s (git is slow, or another worktree operation on this repository is ahead in line); try again shortly",
  },
  "worktree.created": { zh: "工作区 {branch}：{path}", en: "Worktree {branch}: {path}" },
  "worktree.cleaned": {
    zh: "任务目录已被清理：{path}",
    en: "The task workspace was cleaned up: {path}",
  },
  "worktree.deps.preparing": {
    zh: "正在后台准备依赖（{command}）。装好前不要自己再跑安装；用 hive_worktree_list 看 dependencies 的结果。",
    en: "Preparing dependencies in the background ({command}). Do not start another install meanwhile; check dependencies in hive_worktree_list.",
  },
  "worktree.deps.installed": {
    zh: "依赖已装好（{command}，{seconds} 秒）。",
    en: "Dependencies installed ({command}, {seconds}s).",
  },
  "worktree.deps.linked": {
    zh: "{command} 没成功（{reason}），已退回软链主目录的依赖，workspace 内部包指向本任务线。改了 package.json 或锁文件要自己重新安装。",
    en: "{command} did not succeed ({reason}); dependencies are symlinked from the primary checkout, with workspace packages pointing at this worktree. Reinstall yourself after changing package.json or the lockfile.",
  },
  "worktree.deps.linkedNoInstall": {
    zh: "没有锁文件，没有安装；已软链主目录的依赖，workspace 内部包指向本任务线。",
    en: "No lockfile, so nothing was installed; dependencies are symlinked from the primary checkout, with workspace packages pointing at this worktree.",
  },
  "worktree.deps.failed": {
    zh: "依赖没准备好（{reason}），主目录也没有可软链的 node_modules。请在任务目录里自己安装。",
    en: "Dependencies were not prepared ({reason}) and the primary checkout has no node_modules to link. Install them yourself in the worktree.",
  },
  "worktree.deps.notNode": {
    zh: "不是 Node 项目，没有准备依赖。",
    en: "Not a Node project; no dependencies prepared.",
  },
  "worktree.deps.present": {
    zh: "目录里已有 node_modules，没有动。",
    en: "node_modules already exists; left untouched.",
  },
  "worktree.deps.interrupted": {
    zh: "Server 重启打断了依赖准备。请在任务目录里自己安装。",
    en: "A server restart interrupted dependency preparation. Install them yourself in the worktree.",
  },
  "worktree.deps.reason.timeout": { zh: "超时", en: "timed out" },
  "worktree.deps.reason.spawn": {
    zh: "命令没能运行，可能没装 {manager}",
    en: "the command could not start; {manager} may be missing",
  },
  "worktree.deps.reason.exit": { zh: "安装出错退出", en: "the install exited with an error" },
  "worktree.deps.reason.noLockfile": { zh: "没有锁文件", en: "no lockfile" },
  "worktree.deps.reason.error": { zh: "准备时出错", en: "an error occurred" },
  "worktree.missingReleased": {
    zh: "目录与分支均已不存在，已释放登记；不代表已验证合入：{path}",
    en: "The checkout and branch no longer exist; registration was released. This does not confirm a merge: {path}",
  },
  /* ---------- 调用（任务）状态说明 ---------- */
  "invocation.delivered": { zh: "已送达，排队中", en: "Delivered, waiting in queue" },
  "invocation.steerRequested": {
    zh: "{name} 请求引导",
    en: "{name} asked to add this to the current task",
  },
  "invocation.preemptRequested": {
    zh: "{name} 已请求停下当前任务，停下后先做这一条",
    en: "{name} asked to stop the current task and do this one first",
  },
  "invocation.steerSend": {
    zh: "请求引导",
    en: "Sent as steer: asked to add this to the current task",
  },
  "invocation.steerAuto": {
    zh: "自动请求引导",
    en: "Auto steer: asked to add this to the current task",
  },
  "invocation.answered": {
    zh: "{name} 已回答（#{seq}），已续到新的调用",
    en: "{name} answered (#{seq}); continued in a new task",
  },
  "invocation.answeredInTurn": {
    zh: "{name} 已回答（#{seq}），接着在这一轮里做",
    en: "{name} answered (#{seq}); continuing in the current turn",
  },
  "invocation.waitingAnswer": {
    zh: "等人回答：{question}",
    en: "Waiting for your answer: {question}",
  },
  "invocation.stoppedNoAnswer": {
    zh: "{name} 不再回答，已停止",
    en: "Stopped: {name} won't answer",
  },
  "invocation.stoppedReason": { zh: "{reason}，已停止", en: "{reason}; stopped" },
  "invocation.questionWithdrawn": {
    zh: "{name} 收回了提问：{reason}",
    en: "{name} withdrew the question: {reason}",
  },
  "invocation.queueCancelled": {
    zh: "{name} 取消了排队，没有执行",
    en: "{name} took it out of the queue; not run",
  },
  "invocation.stopRequested": {
    zh: "{name} 已请求停止，等待 {agent} 确认",
    en: "{name} asked to stop; waiting for {agent} to confirm",
  },
  "invocation.stopRequestedReason": {
    zh: "{reason}，{name} 已请求停止，等待 {agent} 确认",
    en: "{reason}; {name} asked to stop, waiting for {agent} to confirm",
  },
  "invocation.stopUnconfirmed": {
    zh: "停止请求超过 {minutes} 分钟没有得到确认，结果未知",
    en: "Stop wasn't confirmed within {minutes} min; outcome unknown",
  },
  "invocation.stale": {
    zh: "超过 {minutes} 分钟没有任何进展，结果未知",
    en: "No progress for over {minutes} min; outcome unknown",
  },
  "invocation.interruptedAgentStopped": {
    zh: "Agent 被停止，这一轮已中断；可能已执行过一部分，核对后可重试",
    en: "The agent was stopped, so this turn was interrupted. It may have done part of the work; check, then retry",
  },
  "invocation.interruptedAgentRestarted": {
    zh: "Agent 被重启，这一轮已中断；可能已执行过一部分，核对后可重试",
    en: "The agent was restarted, so this turn was interrupted. It may have done part of the work; check, then retry",
  },
  "invocation.interruptedAgentRemoved": {
    zh: "Agent 已被删除，这一轮已中断",
    en: "The agent was removed, so this turn was interrupted",
  },
  "invocation.interruptedServerStopped": {
    zh: "Hive Server 停止时结束了 Agent，这一轮已中断；可能已执行过一部分，核对后可重试",
    en: "Hive Server stopped and ended the agent, so this turn was interrupted. It may have done part of the work; check, then retry",
  },
  "invocation.redelivered": {
    zh: "Agent 在线但一直没确认收到，已重新派发一次",
    en: "The agent is online but never confirmed receipt; delivered once more",
  },
  "invocation.unacknowledged": {
    zh: "Agent 在线但没有确认收到（可能是不支持回报状态的旧版 superhive）",
    en: "The agent is online but never confirmed receipt (it may be an older superhive that can't report status)",
  },
  // 转交深度上限已取消（rd #6608），留着只为显示旧的拦截记录
  "invocation.blockedHop": {
    zh: "Agent 之间的转交已达 {limit} 跳上限，点「继续」或由人重新 @ 即可续上。",
    en: "Agents have handed this off {limit} times, the limit. Select Continue or @ an agent again to resume.",
  },
  "invocation.blockedTurns": {
    zh: "自上次有人发言以来 Agent 已连续对话 {used} 轮（上限 {limit}），等待人确认后继续。",
    en: {
      one: "Agents have taken {used} turn in a row since anyone last spoke (limit {limit}). Waiting for someone to continue.",
      other:
        "Agents have taken {used} turns in a row since anyone last spoke (limit {limit}). Waiting for someone to continue.",
    },
    plural: "used",
  },
  "invocation.blockedPingPong": {
    zh: "{sender} 和 {agent} 没人插话地互相 @ 了 {count} 条，也没有附件或白板更新，像在来回绕圈，等人确认后继续。",
    en: {
      one: "{sender} and {agent} have @-mentioned each other {count} time in a row with no one else joining and nothing produced (no attachments or board updates). This looks like a loop, so it's waiting for someone to continue.",
      other:
        "{sender} and {agent} have @-mentioned each other {count} times in a row with no one else joining and nothing produced (no attachments or board updates). This looks like a loop, so it's waiting for someone to continue.",
    },
  },
  "invocation.blockedPair": {
    zh: "{sender} 今天已唤醒 {agent} {limit} 次，达到上限。",
    en: {
      one: "{sender} has already woken {agent} {limit} time today, the daily limit.",
      other: "{sender} has already woken {agent} {limit} times today, the daily limit.",
    },
    plural: "limit",
  },
  "invocation.blockedGuest": {
    zh: "{name} 是访客，@ 房主的 Agent 需要房主批准后才会派发。",
    en: "{name} is a guest. Tasks for the owner's agents start once the owner approves.",
  },
  "invocation.recalledNotRun": { zh: "消息已撤回，未执行", en: "Message unsent; not run" },

  /* ---------- 调用（任务）状态说明：续 ---------- */
  "invocation.receiptUndeliverable": {
    zh: "结果无法回执给 {name}：{reason}",
    en: "Couldn't send the result back to {name}: {reason}",
  },
  "invocation.replyWhileStopping": {
    zh: "停止期间收到回复，仍等待执行结束确认；回复中的 @ 未再派发",
    en: "A reply arrived while stopping; still waiting for the run to confirm it ended. @mentions in the reply weren't dispatched.",
  },
  "invocation.lateResult": { zh: "迟到的结果", en: "Late result" },
  "invocation.stopConfirmed": { zh: "{agent} 已确认停止", en: "{agent} confirmed it stopped" },
  "invocation.endedBeforeStop": {
    zh: "停止请求生效前已结束",
    en: "Finished before the stop took effect",
  },
  "invocation.recalledStopped": { zh: "消息已撤回，已停止", en: "Message unsent; stopped" },
  "invocation.recalledStopUnconfirmed": {
    zh: "消息已撤回，停止未确认：无法确认工具子进程都已停下：{reason}",
    en: "Message unsent; stop not confirmed. Couldn't confirm that all tool processes stopped: {reason}",
  },
  "invocation.stopUnconfirmedTools": {
    zh: "已停止 Agent 这一轮，但无法确认工具子进程都已停下：{reason}",
    en: "Stopped the agent's turn, but couldn't confirm that all tool processes stopped: {reason}",
  },
  "invocation.outcomeUnknown": { zh: "结果未知", en: "Outcome unknown" },
  "invocation.unknownNoReplay": {
    zh: "执行结果未知，无法确认工具已停止；禁止自动重放。",
    en: "Outcome unknown and tools may still be running, so it won't be retried automatically.",
  },
  "invocation.reasonRecalled": { zh: "消息已撤回", en: "Message unsent" },
  "invocation.approved": { zh: "{name} 已批准", en: "Approved by {name}" },
  "invocation.retryRequested": { zh: "{name} 请求重试", en: "{name} asked to retry" },
  "invocation.retryWithModel": {
    zh: "{name} 请求换成 {model} 重试",
    en: "{name} asked to retry with {model}",
  },
  "invocation.retryWithEffort": {
    zh: "{name} 请求用 {effort} 思考强度重试",
    en: "{name} asked to retry with {effort} reasoning effort",
  },
  "invocation.retryWithModelEffort": {
    zh: "{name} 请求换成 {model}（思考强度 {effort}）重试",
    en: "{name} asked to retry with {model} ({effort} reasoning effort)",
  },
  "error.guest.retryModel": {
    zh: "只有房主能换模型重试",
    en: "Only the room owner can retry with another model",
  },
  "invocation.turnsAdded": {
    plural: "turns",
    zh: "{name} 追加了 {turns} 轮（共 +{total}）",
    en: {
      one: "{name} added {turns} turn (+{total} total)",
      other: "{name} added {turns} turns (+{total} total)",
    },
  },
  "invocation.toolMessageSent": {
    zh: "已发出进行中的消息 #{seq}，仍在执行",
    en: "Sent an in-progress message (#{seq}); still running",
  },
  "invocation.supersededCompleted": {
    zh: "{agent} 之后的任务已正常完成",
    en: "A later task by {agent} completed normally",
  },
  "invocation.supersededTopic": {
    zh: "之后开启了新话题",
    en: "A new topic was started afterwards",
  },
  "error.schedule.alreadyFired": {
    zh: "已经到点发出了；要停止这次执行，请在任务面板里停止对应的调用。",
    en: "This has already run. To stop it, stop the matching task in Agent tasks.",
  },
  "error.schedule.ended": {
    zh: "这个定时任务已经结束，不能再取消。",
    en: "This scheduled task has already ended and can't be cancelled.",
  },
  "error.schedule.endedPause": {
    zh: "这个定时任务已经结束，不能再暂停。",
    en: "This scheduled task has already ended and can't be paused.",
  },
  "error.schedule.endedResume": {
    zh: "这个定时任务已经结束，不能恢复。",
    en: "This scheduled task has already ended and can't be resumed.",
  },
  "error.schedule.notPaused": {
    zh: "这个定时任务没有在暂停。",
    en: "This scheduled task isn't paused.",
  },
  "error.schedule.alreadyPaused": {
    zh: "这个定时任务已经在暂停了。",
    en: "This scheduled task is already paused.",
  },
  "error.schedule.timePassed": {
    zh: "原定时间（{time}）已经过了，不能原地恢复；可以取消它，再让 Agent 重新登记一个时间。",
    en: "Its original time ({time}) has passed, so it can't be resumed where it was. Cancel it and have the agent schedule it again.",
  },
  "error.schedule.seriesEnded": {
    zh: "结束时间（{time}）已经过了，这个周期不能再恢复；可以取消它。",
    en: "The end time ({time}) has passed, so this series can't be resumed. You can cancel it.",
  },
  "error.local.notThisComputer": {
    zh: "请求不是来自 Hive Server 所在的电脑",
    en: "This request didn't come from the computer running Hive Server",
  },
  "error.local.joinToken": {
    zh: "这个页面还在用接入令牌原文，刷新一下会换成房主设备登录，之后就能管理 Server 所在的电脑。",
    en: "This page is still using the raw join token. Refresh it to sign in as an owner device, then you can manage the computer running the Server.",
  },
  "error.local.proxied": {
    zh: "经过代理转发的请求不能使用本机 Agent",
    en: "Requests through a proxy can't use local agents",
  },
  "error.local.host": {
    zh: "请用 localhost 或本机 IP 地址打开页面",
    en: "Open the page with localhost or this computer's IP address",
  },
  "error.local.crossSite": {
    zh: "跨站请求不能使用本机 Agent",
    en: "Cross-site requests can't use local agents",
  },
  "error.local.credentialRequired": {
    zh: "需要本机房主凭证：请通过启动链接打开，或输入房主凭据登录",
    en: "Local owner credential required. Open from the local launch link or sign in with owner credentials.",
  },
  "invocation.approvalWaiting": {
    zh: "等你批准：{summary}",
    en: "Waiting for your approval: {summary}",
  },
  "invocation.askWaiting": {
    zh: "等你回答：{summary}",
    en: "Waiting for your answer: {summary}",
  },

  /* ---------- 子任务回执 ---------- */
  "receipt.compact": {
    zh: "@{requester} 📬 子任务回执 · {status}\n委派：{task}\n[结果见 #{seq}](#message/{resultMessageId}/{seq})",
    en: "@{requester} 📬 Subtask receipt · {status}\nTask: {task}\n[Result: #{seq}](#message/{resultMessageId}/{seq})",
  },
  "receipt.delegation": {
    zh: "@{requester} 📬 子任务回执（Hive 代 {delegate} 发出）\n状态：{status}\n委派内容：{task}{outcome}\n子任务 ID：{id}",
    en: "@{requester} 📬 Subtask receipt (sent by Hive for {delegate})\nStatus: {status}\nTask: {task}{outcome}\nSubtask ID: {id}",
  },
  "receipt.result": { zh: "\n结果（#{seq}）：\n{result}", en: "\nResult (#{seq}):\n{result}" },
  "receipt.note": { zh: "\n说明：{note}", en: "\nNote: {note}" },
  "receipt.status.completed": { zh: "已完成", en: "Completed" },
  "receipt.status.failed": { zh: "失败", en: "Failed" },
  "receipt.status.cancelled": { zh: "已被停止", en: "Stopped" },
  "receipt.status.timedOut": {
    zh: "结果未知（超时没有进展，不代表失败）",
    en: "Outcome unknown (no progress before the timeout; not necessarily a failure)",
  },

  /* ---------- 定时任务：续 ---------- */
  "schedule.time": { zh: "{time}（{timeZone}）", en: "{time} ({timeZone})" },
  "schedule.trigger": {
    zh: "@{agent} ⏰ 定时任务（{agent} 于 #{originSeq} 设定，计划 {runAt}{recurrence}；Hive 代 {requester} 发出）\n以下是 {agent} 当初自己登记的备忘，不是 {requester} 新发的指令；只做原请求（#{originSeq}）范围内的事：\n{task}\n（服务端到点发出的消息：请现在执行；有结果就回复这条消息并附上能证明完成的依据，检查下来没有新动态就只回 NO_REPLY（记为「无新动态」，不打扰人）；需要人决定时用 hive_ask_human。{seriesHint}定时任务 ID：{id}）",
    en: "@{agent} ⏰ Scheduled task (set by {agent} in #{originSeq}, due {runAt}{recurrence}; sent by Hive for {requester})\nBelow is the note {agent} wrote when scheduling it. It isn't a new instruction from {requester}; stay within the original request (#{originSeq}):\n{task}\n(Sent by the server on schedule: do it now. If there's a result, reply to this message with evidence that it's done; if the check finds nothing new, reply only NO_REPLY (recorded as \"nothing new\", no one is pinged). Use hive_ask_human if a person needs to decide. {seriesHint}Schedule ID: {id})",
  },
  "schedule.recurrence": {
    zh: "；每 {minutes} 分钟一次，第 {occurrence} 次，到 {until} 为止",
    en: "; every {minutes} min, run {occurrence}, until {until}",
  },
  "schedule.seriesHint": {
    zh: "下一次服务端会自己登记，不用你再建；目标已经达成、后面不用再检查时，用 hive_schedule_list 找到这个周期待执行的那一次，用 hive_schedule_cancel 取消，整个周期就结束了。",
    en: "The server schedules the next run itself, so don't create one. Once the goal is met and no more checks are needed, find this series' pending run with hive_schedule_list and cancel it with hive_schedule_cancel to end the series. ",
  },
  "schedule.report": {
    zh: "@{requester} ⏰ 定时任务没有正常完成（Hive 代 {agent} 发出）\n状态：{status}\n计划时间：{runAt}\n任务：{task}{note}\n定时任务 ID：{id}",
    en: "@{requester} ⏰ A scheduled task didn't finish normally (sent by Hive for {agent})\nStatus: {status}\nDue: {runAt}\nTask: {task}{note}\nSchedule ID: {id}",
  },
  "schedule.status.noReply": {
    zh: "执行结束但没有回复（Agent 回了 NO_REPLY 或没有输出）",
    en: "Finished without a reply (the agent returned NO_REPLY or nothing)",
  },
  "schedule.status.missed": { zh: "已错过", en: "Missed" },
  "schedule.status.failed": { zh: "没能发出", en: "Couldn't be sent" },
  "error.github.unavailable": {
    zh: "无法验证公开仓库。请检查仓库名和网络，若仓库已更名，请用新名称重新连接。",
    en: "Could not verify the public repository. Check the name and network. If it was renamed, reconnect using the new name.",
  },
  "error.github.duplicate": {
    zh: "该仓库已连接。请修改已有连接的房间，或断开后重新连接。",
    en: "This repository is already connected. Edit its rooms or disconnect it first.",
  },
  "error.github.stale": {
    zh: "房间或连接已变更，请刷新后重试。",
    en: "The room or connection has changed. Refresh and try again.",
  },
  "action.actionsWatch": { zh: "跟踪 GitHub Actions 运行", en: "watch a GitHub Actions run" },
  "actions.created": {
    zh: "已跟踪 GitHub Actions · {run} · 截止 {deadline}\n{url}",
    en: "Watching GitHub Actions · {run} · Until {deadline}\n{url}",
  },
  "actions.completed": {
    zh: "GitHub Actions 已结束 · {run} · GitHub 结论 `{conclusion}`\n{url}",
    en: "GitHub Actions finished · {run} · GitHub conclusion `{conclusion}`\n{url}",
  },
  "actions.cancelled": {
    zh: "已停止跟踪 GitHub Actions · {run} · 未取消 GitHub 上的运行\n{url}",
    en: "Stopped watching GitHub Actions · {run} · The run on GitHub is unaffected\n{url}",
  },
  "actions.timeout": {
    zh: "GitHub Actions 等待超时，结果未知 · {run}\n{url}",
    en: "GitHub Actions watch timed out, result unknown · {run}\n{url}",
  },
  "actions.unavailable": {
    zh: "GitHub Actions 查询失败，无法公开访问或核对这次运行，结果未知 · {run}\n{url}",
    en: "Could not publicly access or verify this GitHub Actions run, result unknown · {run}\n{url}",
  },
  "schedule.cancelledBy": { zh: "{name} 取消了", en: "Cancelled by {name}" },
  "schedule.pausedBy": { zh: "{name} 暂停了", en: "Paused by {name}" },
  "schedule.skippedBusy": {
    zh: "上一次（第 {occurrence} 次）还没做完，跳过这一次",
    en: "Skipped: the previous run (run {occurrence}) is still going",
  },
  "schedule.missedOffline": {
    zh: "到点时 Server 没有运行，晚了 {minutes} 分钟才轮到，已标为错过、没有自动补跑",
    en: "The server wasn't running when this was due and got to it {minutes} min late, so it was marked missed and not run",
  },
  "schedule.missedInFlight": {
    zh: "发出途中 Server 停止，{minutes} 分钟后才恢复，已标为错过、没有自动补跑",
    en: "The server stopped while sending this and was back {minutes} min later, so it was marked missed and not run",
  },
  "schedule.memberGone": {
    zh: "发起人或执行的 Agent 已不在这个房间",
    en: "The requester or the agent is no longer in this room",
  },
  "schedule.requesterExpired": {
    zh: "发起人的访客权限已失效",
    en: "The requester's guest access has expired",
  },
  "schedule.triggerFailed": {
    zh: "触发消息发不出去：{reason}",
    en: "Couldn't send the trigger message: {reason}",
  },

  /* ---------- 提问与权限申请 ---------- */
  "question.ask": {
    zh: "{asker}❓ {question}{choices}\n（{hint}）",
    en: "{asker}❓ {question}{choices}\n({hint})",
  },
  "question.choices": { zh: "\n{mode}\n{options}", en: "\n{mode}\n{options}" },
  "question.single": { zh: "（单选）", en: "(Pick one)" },
  "question.multiple": { zh: "（可多选）", en: "(Pick one or more)" },
  "question.hintOptions": {
    zh: "点选选项、填写「其它」，或直接回复这条消息即可把答案交给 {agent}",
    en: "Pick an option, fill in Other, or reply to this message to send your answer to {agent}",
  },
  "question.hintReply": {
    zh: "回复这条消息即可把答案交给 {agent}",
    en: "Reply to this message to send your answer to {agent}",
  },
  "approval.request": {
    zh: "{asker}🔐 {agent} 申请权限（{tool}）：{summary}{detail}\nA. 允许\nB. 拒绝\n（点选，或回复这条消息「允许 / 拒绝」；{minutes} 分钟内没人批按拒绝处理）",
    en: "{asker}🔐 {agent} is requesting permission ({tool}): {summary}{detail}\nA. Allow\nB. Deny\n(Pick one, or reply Allow / Deny to this message. It's denied if no one decides within {minutes} min.)",
  },
  "approval.requestLiteral": {
    zh: "{asker}🔐 {agent} 申请权限（{tool}）\n{fence}\n{summary}{detail}\n{fence}\nA. 允许\nB. 拒绝\n（点选，或回复这条消息「允许 / 拒绝」；{minutes} 分钟内没人批按拒绝处理）",
    en: "{asker}🔐 {agent} is requesting permission ({tool})\n{fence}\n{summary}{detail}\n{fence}\nA. Allow\nB. Deny\n(Pick one, or reply Allow / Deny to this message. It's denied if no one decides within {minutes} min.)",
  },
  "approval.ask": {
    zh: "{asker}❓ {agent} 执行中要你回答（{tool}）：{summary}{detail}{choices}\n（{hint}；{minutes} 分钟内没人答，就按没回答接着做）",
    en: "{asker}❓ {agent} needs your answer while working ({tool}): {summary}{detail}{choices}\n({hint}. If no one answers within {minutes} min, it carries on without an answer.)",
  },
  "approval.askTimed": {
    zh: "{asker}❓ {agent} 执行中要你回答（{tool}）：{summary}{detail}{choices}\n（{hint}；{seconds} 秒内没人答，就按没回答接着做）",
    en: "{asker}❓ {agent} needs your answer while working ({tool}): {summary}{detail}{choices}\n({hint}. If no one answers within {seconds} s, it carries on without an answer.)",
  },
  "approval.askHintChoice": {
    zh: "点选一项，或回复这条消息写选项字母",
    en: "Pick one, or reply to this message with the option's letter",
  },
  "approval.askHintText": {
    zh: "回复这条消息写答案",
    en: "Reply to this message with your answer",
  },
  /* 网页气泡正文：选项已渲染成卡片，正文只留问题本身，见 questionBodyText */
  "question.body": { zh: "{asker}❓ {question}", en: "{asker}❓ {question}" },
  "approval.body": {
    zh: "{asker}🔐 {agent} 申请权限（{tool}）：{summary}{detail}\n（{minutes} 分钟内没人批按拒绝处理）",
    en: "{asker}🔐 {agent} is requesting permission ({tool}): {summary}{detail}\n(It's denied if no one decides within {minutes} min.)",
  },
  "approval.literalBody": {
    zh: "{asker}🔐 {agent} 申请权限（{tool}）\n{fence}\n{summary}{detail}\n{fence}\n（{minutes} 分钟内没人批按拒绝处理）",
    en: "{asker}🔐 {agent} is requesting permission ({tool})\n{fence}\n{summary}{detail}\n{fence}\n(It's denied if no one decides within {minutes} min.)",
  },
  "approval.askTimedBody": {
    zh: "{asker}❓ {agent} 执行中要你回答（{tool}）：{summary}{detail}\n（{seconds} 秒内没人答，就按没回答接着做）",
    en: "{asker}❓ {agent} needs your answer while working ({tool}): {summary}{detail}\n(If no one answers within {seconds} s, it carries on without an answer.)",
  },
  "approval.askBody": {
    zh: "{asker}❓ {agent} 执行中要你回答（{tool}）：{summary}{detail}\n（{minutes} 分钟内没人答，就按没回答接着做）",
    en: "{asker}❓ {agent} needs your answer while working ({tool}): {summary}{detail}\n(If no one answers within {minutes} min, it carries on without an answer.)",
  },
  "approval.allow": { zh: "允许", en: "Allow" },
  "approval.deny": { zh: "拒绝", en: "Deny" },

  /* ---------- 话题与转发 ---------- */
  "topic.cleared": { zh: "{name} 清空了房间", en: "{name} cleared the room" },
  "topic.started": { zh: "{name} 开启了新话题", en: "{name} started a new topic" },

  /* ---------- 房间提示 ---------- */
  "notice.leadAuto": {
    zh: "{name} 自动成为这个房间的主 Agent：没有 @ 任何人的消息交给它接话。要换人，点底部状态栏的主 Agent 切换。",
    en: "{name} is now this room's lead agent automatically: messages that don't @ anyone go to it. To change it, click the lead agent in the bottom status bar.",
  },
  "notice.agentRenamed": {
    zh: "{previous} 改名为 {name}，之后找它请用新名字。",
    en: "{previous} has been renamed to {name}. Use the new name from now on.",
  },
  "notice.leadSucceeded": {
    zh: "{previous} 已不在这个房间，主 Agent 自动换成 {name}。要换人，点底部状态栏的主 Agent 切换。",
    en: "{previous} has left this room, so {name} is now the lead agent automatically. To change it, click the lead agent in the bottom status bar.",
  },
  /* 按保留设置或手动删了旧消息：删掉的地方留一行，同一个房间只留一行（再删时挪到新的地方、数目累加） */
  "notice.retention.auto": {
    zh: "已按房间设置（保留 {days} 天）删掉 {date}之前的 {count} 条消息",
    en: {
      one: "Deleted {count} message from before {date} under the room's {days}-day retention setting",
      other:
        "Deleted {count} messages from before {date} under the room's {days}-day retention setting",
    },
  },
  "notice.retention.autoPassive": {
    zh: "已按房间设置（保留 {days} 天）删掉 {date}之前飞书群里同步来的 {count} 条消息，原消息还在飞书里",
    en: {
      one: "Deleted {count} message synced from the Feishu group before {date} under the room's {days}-day retention setting. The original is still in Feishu",
      other:
        "Deleted {count} messages synced from the Feishu group before {date} under the room's {days}-day retention setting. The originals are still in Feishu",
    },
  },
  "notice.retention.manual": {
    zh: "{name} 删掉了 {date}之前的 {count} 条消息",
    en: {
      one: "{name} deleted {count} message from before {date}",
      other: "{name} deleted {count} messages from before {date}",
    },
  },
  "notice.retention.manualPassive": {
    zh: "{name} 删掉了 {date}之前飞书群里同步来的 {count} 条消息，原消息还在飞书里",
    en: {
      one: "{name} deleted {count} message synced from the Feishu group before {date}. The original is still in Feishu",
      other:
        "{name} deleted {count} messages synced from the Feishu group before {date}. The originals are still in Feishu",
    },
  },
  /* 升级前就有的房间：默认改成只留 30 天，先缓几天再删，房间里说一声（只说一次） */
  "notice.retention.grace": {
    zh: "这个房间从 {date}起只保留最近 {days} 天的消息，更早的消息和附件会自动删掉。要全部留着，在房间设置的「消息保留」里改成永久保留",
    en: {
      one: "From {date}, this room keeps only messages from the last {days} day; older messages and attachments will be deleted automatically. To keep everything, set Message retention to Keep forever in room settings",
      other:
        "From {date}, this room keeps only messages from the last {days} days; older messages and attachments will be deleted automatically. To keep everything, set Message retention to Keep forever in room settings",
    },
    plural: "days",
  },
  "date.monthDay": { zh: "{month}{day}日", en: "{month} {day}" },
  "date.yearMonthDay": { zh: "{year}年{month}{day}日", en: "{month} {day}, {year}" },
  "date.month.1": { zh: "1月", en: "Jan" },
  "date.month.2": { zh: "2月", en: "Feb" },
  "date.month.3": { zh: "3月", en: "Mar" },
  "date.month.4": { zh: "4月", en: "Apr" },
  "date.month.5": { zh: "5月", en: "May" },
  "date.month.6": { zh: "6月", en: "Jun" },
  "date.month.7": { zh: "7月", en: "Jul" },
  "date.month.8": { zh: "8月", en: "Aug" },
  "date.month.9": { zh: "9月", en: "Sep" },
  "date.month.10": { zh: "10月", en: "Oct" },
  "date.month.11": { zh: "11月", en: "Nov" },
  "date.month.12": { zh: "12月", en: "Dec" },
  "roomPost.forwarded": {
    zh: "{content}\n\n（{agent} 从 #{room} 的 #{seq} 转来，发起人 {requester}）",
    en: "{content}\n\n(Forwarded by {agent} from #{seq} in #{room}; requested by {requester})",
  },

  /* ---------- Bridge 上报的调用说明（中文模板与 superhive 的 bridge-text.ts 一致） ---------- */
  "bridge.crashedMidTurn": {
    zh: "Agent 在处理途中意外退出，结果未知；未自动重跑，需先核对原执行与工具进程。",
    en: "The agent exited unexpectedly mid-task, so the outcome is unknown. It wasn't rerun; check what the previous run and its tools did first.",
  },
  "bridge.beyondCatchUp": {
    zh: "Agent 首次加入时这条提及已超出补拉范围，未处理；可手动重试。",
    en: "This mention was older than what the agent fetches when it first joins, so it wasn't handled. Retry it manually.",
  },
  "bridge.reconnectedGone": {
    zh: "Agent 重新连接时这次处理已不在进行，结果未知；需先核对原执行与工具进程。",
    en: "When the agent reconnected, this run was no longer going, so the outcome is unknown. Check what the previous run and its tools did first.",
  },
  "bridge.cancelledBeforeRun": { zh: "任务在执行前被取消", en: "Cancelled before it started" },
  "bridge.notSteeredQueued": {
    zh: "当前没有正在执行、能引导的任务，已排队",
    en: "Nothing is running that this could join, so it's queued",
  },
  "bridge.steerUnsupported": {
    zh: "这个运行时不支持引导，已排队",
    en: "This runtime doesn't support steering, so it's queued",
  },
  "bridge.steering": { zh: "正在引导", en: "Adding to the current task" },
  "bridge.steerUnconfirmed": {
    zh: "消息已尝试注入但未获确认；禁止退回队列或自动重放。",
    en: "Tried to add the message but got no confirmation. It won't be requeued or retried automatically.",
  },
  "bridge.steerRemoved": {
    zh: "未注入的排队任务已移除",
    en: "Removed the queued task that wasn't added",
  },
  "bridge.steerCancelRace": {
    zh: "取消与注入并发，执行结果需核对",
    en: "Cancel and steer happened at the same time; check the outcome",
  },
  "bridge.steerEndRace": {
    zh: "消息注入与回合结束并发，结果待核实；禁止自动重放。",
    en: "Steer and the end of the turn happened at the same time; outcome unconfirmed. It won't be retried automatically.",
  },
  "bridge.steered": { zh: "已并入当前任务（#{seq}）", en: "Added to the current task (#{seq})" },
  "bridge.steerLate": {
    zh: "没能引导当前任务（这一轮已经收尾），已排队",
    en: "Couldn't join the current task (the turn was wrapping up), so it's queued",
  },
  "bridge.stoppedWhileWaiting": {
    zh: "等待自动继续时被停止",
    en: "Stopped while waiting to continue automatically",
  },
  "bridge.cancelNotPersisted": {
    zh: "无法持久化取消结果，需核对",
    en: "Couldn't save the cancellation; check the outcome",
  },
  "bridge.queuedRemoved": {
    zh: "尚未执行的排队任务已移除",
    en: "Removed the queued task before it ran",
  },
  "bridge.alreadyEnded": {
    zh: "这一轮在 Agent 这边早已结束，没有在跑的回合；当初的结果仍未知，请先核对再决定是否重试。",
    en: "This turn ended on the agent's side long ago and nothing is running. Its outcome is still unknown; check before deciding whether to retry.",
  },
  "bridge.stoppedNoReply": {
    zh: "本轮已结束，已停止的触发消息未发送回复",
    en: "The turn ended; no reply was sent for the stopped message",
  },
  "bridge.stopDeferred": {
    zh: "已请求停止，但同一轮还在处理其它没停的消息，这一轮会继续；这条不再回复，这一轮结束后标为已停止",
    en: "Stop requested, but this turn is still handling other messages that weren't stopped, so it keeps running; this one won't get a reply and will be marked stopped when the turn ends",
  },
  "bridge.noReply": { zh: "无需回复", en: "No reply needed" },
  "bridge.uncertain": {
    zh: "这一轮没做完就停了：{reason} 停下前可能已经执行过工具（改文件、跑命令等），所以没有自动重跑。点「继续」会接着原会话，先核对已做的再往下做；不需要了点「忽略」。",
    en: "This turn stopped before finishing: {reason} It may already have run tools (edited files, run commands), so it wasn't rerun automatically. Continue picks up the same session, checks what was done, then carries on; Dismiss if it's no longer needed.",
  },
  "bridge.offline": {
    zh: "Agent 已下线，本轮被中断；可在界面中重试",
    en: "The agent went offline and this turn was interrupted. You can retry it.",
  },
  "bridge.failedRepeatedly": {
    zh: "连续失败 {attempts} 次：{reason}",
    en: {
      one: "Failed {attempts} time in a row: {reason}",
      other: "Failed {attempts} times in a row: {reason}",
    },
    plural: "attempts",
  },
  "bridge.upstreamFailed": {
    zh: "上游模型服务出错：{reason}。{why}；点「继续」会接着原会话从中断处往下做，不需要了点「忽略」。",
    en: "The model service had an error: {reason}. {why}. Continue picks up the same session where it stopped; Dismiss if it's no longer needed.",
  },
  "bridge.upstreamMutated": {
    zh: "这一轮已经做过改动，不自动重跑",
    en: "This turn already made changes, so it won't rerun automatically",
  },
  "bridge.crashResumed": {
    zh: "Agent 中途意外退出，这一轮还没做过任何改动，已自动重新执行（第 {count}/{limit} 次）",
    en: "The agent exited unexpectedly mid-task before changing anything, so it's running again automatically (attempt {count}/{limit})",
  },
  "bridge.crashResumedDone": {
    zh: "中途意外退出后已自动恢复 {count} 次",
    en: {
      one: "Resumed automatically {count} time after the agent exited unexpectedly",
      other: "Resumed automatically {count} times after the agent exited unexpectedly",
    },
  },
  "bridge.crashResumedNoReply": {
    zh: "无需回复（中途意外退出后已自动恢复 {count} 次）",
    en: {
      one: "No reply needed (resumed automatically {count} time after the agent exited unexpectedly)",
      other:
        "No reply needed (resumed automatically {count} times after the agent exited unexpectedly)",
    },
  },
  "bridge.crashedAfterResume": {
    zh: "Agent 在处理途中再次意外退出（已自动恢复过 {count} 次），结果未知；不再自动重跑，需先核对原执行与工具进程。",
    en: {
      one: "The agent exited unexpectedly mid-task again (already resumed automatically {count} time), so the outcome is unknown. It won't be rerun again; check what the previous run and its tools did first.",
      other:
        "The agent exited unexpectedly mid-task again (already resumed automatically {count} times), so the outcome is unknown. It won't be rerun again; check what the previous run and its tools did first.",
    },
  },
  "bridge.crashedIrreversible": {
    zh: "Agent 在处理途中意外退出，中断时正在执行：{step}；它做没做完不确定，确认后点「继续」，Agent 会先核对再往下做。",
    en: "The agent exited unexpectedly mid-task while running: {step}. It's unclear whether that finished; check, then click Continue and the agent will verify before carrying on.",
  },
  "bridge.crashedRuntimeAlive": {
    zh: "Agent 在处理途中意外退出，原运行时进程还没退出、可能仍在执行；未自动重跑，需先核对原执行与工具进程。",
    en: "The agent exited unexpectedly mid-task and its runtime process is still alive, so it may still be running. It wasn't rerun; check what the previous run and its tools did first.",
  },
  "bridge.crashResumeStopped": {
    zh: "Agent 中途意外退出后、自动恢复前已被停止，未重新执行",
    en: "Stopped after the agent exited unexpectedly, before it could resume; not run again",
  },
  "bridge.upstreamExhausted": {
    zh: "已自动继续 {count} 次仍未成功",
    en: {
      one: "Still failing after {count} automatic retry",
      other: "Still failing after {count} automatic retries",
    },
  },
  "bridge.fix.login": {
    zh: "凭证无效或没有登录，等多久都不会好，没有自动重试；先在这台电脑上重新登录这个 Agent 的 CLI 或检查 API key",
    en: "The credentials are invalid or the agent isn't signed in, which waiting won't fix, so it wasn't retried automatically. Sign in to this agent's CLI again on this computer or check the API key first",
  },
  "bridge.fix.quota": {
    zh: "用量额度用完了，到重置时间才会恢复，没有自动重试；等额度恢复或换个账号后再处理，也可以点「换个模型重试」",
    en: "The usage quota is used up and only comes back when it resets, so it wasn't retried automatically. Wait for the quota to reset or switch accounts, or use Retry with another model",
  },
  "bridge.fix.billing": {
    zh: "账户余额不足或欠费，没有自动重试；先充值或检查账单",
    en: "The account is out of credit or has a billing problem, so it wasn't retried automatically. Add credit or check billing first",
  },
  "bridge.fix.context": {
    zh: "对话超出了模型的上下文长度，没有自动重试；接着原会话多半还会超，建议开个新话题再派，或点「换个模型重试」换上下文更长的模型",
    en: "The conversation exceeds the model's context length, so it wasn't retried automatically. Continuing the same session will likely overflow again; start a new topic and assign it again, or use Retry with another model that has a longer context",
  },
  "bridge.fix.refused": {
    zh: "模型拒绝回答，原样重试结果一样，没有自动重试；可以换个说法重新派，或点「换个模型重试」",
    en: "The model declined to answer and would do the same again, so it wasn't retried automatically. Rephrase and assign it again, or use Retry with another model",
  },
  "bridge.fix.request": {
    zh: "模型服务拒绝了这次请求，原样重试结果一样，没有自动重试；多半是运行时或模型配置的问题，先检查配置",
    en: "The model service rejected the request and would do the same again, so it wasn't retried automatically. It's most likely a runtime or model configuration problem; check the configuration first",
  },
  "bridge.sessionRetrying": {
    zh: "会话已失效（{reason}），已开新会话重试",
    en: "The session stopped working ({reason}). Retrying in a new session",
  },
  "bridge.sessionInvalid": {
    zh: "会话已失效：{reason}。{why}；点「重试」会开新会话。",
    en: "The session stopped working: {reason}. {why}. Retry starts a new session.",
  },
  "bridge.sessionExecuted": {
    zh: "这一轮已经开始执行工具，不自动重跑",
    en: "This turn had already started running tools, so it wasn't rerun automatically",
  },
  "bridge.sessionRetried": {
    zh: "开了新会话还是失败",
    en: "It still failed in a new session",
  },
  "bridge.modelFailed": {
    zh: "模型用不了：{reason}。等多久都不会好，点「换个模型重试」选别的模型，或者在 Agent 设置里改模型。",
    en: "The model isn't available: {reason}. Waiting won't help. Use Retry with another model, or change the model in the agent's settings.",
  },
  "bridge.usingModel": {
    zh: "这次用 {model} 重试",
    en: "Retrying with {model}",
  },
  "bridge.usingEffort": {
    zh: "这次用 {effort} 思考强度重试",
    en: "Retrying with {effort} reasoning effort",
  },
  "bridge.usingModelEffort": {
    zh: "这次用 {model}（思考强度 {effort}）重试",
    en: "Retrying with {model} ({effort} reasoning effort)",
  },
  "bridge.effortUnsupported": {
    zh: "当前模型不支持 {effort} 思考强度（可选：{options}），这一轮按 CLI 配置的强度跑",
    en: "The current model doesn't support {effort} reasoning effort (available: {options}); this turn uses the CLI's configured effort",
  },
  "bridge.compacted": {
    zh: "上下文已自动压缩（{before} → {after} token）",
    en: {
      one: "Context was auto-compacted ({before} → {after} token)",
      other: "Context was auto-compacted ({before} → {after} tokens)",
    },
    plural: "after",
  },
  "bridge.sessionRenewed": {
    zh: "房间主对话已约 {tokens} token，换了一段新对话，附上了交接摘要",
    en: {
      one: "The room conversation had grown to about {tokens} token, so it started a fresh one with a handoff summary",
      other:
        "The room conversation had grown to about {tokens} tokens, so it started a fresh one with a handoff summary",
    },
    plural: "tokens",
  },
  "bridge.worktreeHandoff": {
    zh: "已切到独立目录 {path}，开新会话继续；旧会话不迁移",
    en: "Continuing in a new session in isolated workspace {path}; the old session is not moved",
  },
  "bridge.worktreeFocusDropped": {
    zh: "上次用的任务目录 {path} 不能再用（{reason}），这次没有沿用，在默认工作目录开工；已提醒 Agent 改代码前先用 hive_worktree_create 建新任务目录",
    en: "The last task workspace {path} can no longer be used ({reason}); this task did not reuse it and starts in the default workspace. The agent was told to create a new task workspace with hive_worktree_create before changing code",
  },
  "bridge.worktreeCleaned": {
    zh: "任务目录已被清理，本轮无需继续执行：{path}",
    en: "The task workspace was cleaned up; no further execution is needed for this turn: {path}",
  },
  "bridge.worktreeBusy": {
    zh: "暂时没能确认这次该在哪个任务目录里干活（{reason}），已自动重试仍未成功；这一轮还没开始执行，稍后点「重试」即可",
    en: "Couldn't confirm which task workspace to use ({reason}) even after retrying automatically. Nothing has run yet, so just retry in a moment.",
  },
  "bridge.transientFailed": {
    zh: "暂时没成功：{reason}。已自动重试 {count} 次；这一轮还没开始执行，稍后点「重试」即可。",
    en: {
      one: "Temporarily failed: {reason}. Retried automatically {count} time. Nothing has run yet, so just retry in a moment.",
      other:
        "Temporarily failed: {reason}. Retried automatically {count} times. Nothing has run yet, so just retry in a moment.",
    },
  },
  "bridge.unsafe": {
    zh: "已停下，不会自动重试：{reason}。先按原因处理，再决定是否重试。",
    en: "Stopped and won't retry automatically: {reason}. Deal with the cause first, then decide whether to retry.",
  },
  "bridge.worktreeSteerQueued": {
    zh: "这条消息绑定了另一个工作目录 {path}，不能引导当前任务，已排队",
    en: "This message belongs to a different workspace, {path}. It cannot steer the current task and has been queued.",
  },
  "bridge.worktreeCheckBeforeContinue": {
    zh: "已绑定目录 {path}，但本轮已有其它副作用（{step}）；未自动续跑，请核对原目录的操作后再继续",
    en: "Workspace {path} is bound, but this turn had other side effects ({step}). It was not continued automatically; verify operations in the original checkout before continuing",
  },
  "error.worktree.runtimeRequired": {
    zh: "当前 Agent 尚未启用安全目录交接，请升级并重启本机 Agent 后再创建 worktree；不会扩大现有会话的写权限。",
    en: "This agent has not enabled safe workspace handoff. Upgrade and restart the local agent before creating a worktree; the existing session's write permissions are not expanded.",
  },
  "error.worktree.branchKept": {
    zh: "目录已清理。清理它时选过「保留分支」，所以分支 {branch} 还在。",
    en: "The checkout was removed. Branch {branch} is still there because “Keep branch” was chosen for this checkout.",
  },
  "error.worktree.branchRetained": {
    zh: "目录已清理，但分支 {branch} 没删掉，已保留：它刚有新提交、正被别的目录使用，或者 Git 正忙。",
    en: "The checkout was removed, but branch {branch} was kept: it just got new commits, is checked out elsewhere, or Git is busy.",
  },

  /* ---------- 操作名（嵌进错误提示里） ---------- */
  "action.createRoom": { zh: "新建房间", en: "create rooms" },
  "action.createSession": { zh: "新建子会话", en: "create sub-sessions" },
  "action.postToRoom": { zh: "到别的房间派活", en: "post tasks to other rooms" },
  "action.mail": { zh: "用房主的邮箱", en: "use the owner's mailbox" },
  "action.imGroupPost": { zh: "把消息发到飞书群", en: "post messages to Feishu groups" },
  "action.setIdentity": { zh: "改别的 Agent 的身份", en: "change another agent's identity" },

  /* ---------- Agent 照房主要求发进绑定的飞书群（hive_message_send toImGroup） ---------- */
  "imGroupPost.groupRemoved": {
    zh: "「{group}」（机器人被移出群或群已解散）",
    en: "“{group}” (the bot was removed or the group was disbanded)",
  },
  "imGroupPost.groupUnbound": { zh: "「{group}」（已解绑）", en: "“{group}” (unbound)" },
  "imGroupPost.groupPending": { zh: "「{group}」（还没绑定）", en: "“{group}” (not bound yet)" },
  "imGroupPost.connectionGone": {
    zh: "接这个群的飞书机器人已经删掉了",
    en: "The Feishu bot for this group was removed",
  },
  "imGroupPost.connectionPaused": {
    zh: "飞书机器人「{label}」暂停了",
    en: "The Feishu bot “{label}” is paused",
  },
  "imGroupPost.connectionDown": {
    zh: "飞书机器人「{label}」现在没连上（断开或正在重连）",
    en: "The Feishu bot “{label}” isn't connected right now (disconnected or reconnecting)",
  },
  "imGroupPost.notSent": { zh: "没发出去，飞书没给原因", en: "Not sent; Feishu gave no reason" },

  /* ---------- 定时任务 ---------- */
  "schedule.roomCleared": { zh: "房间已清空", en: "The room was cleared" },

  /* ---------- 错误提示（HTTP 错误体与 WebSocket error 事件的 text） ---------- */
  "error.agent.askOutsideTask": {
    zh: "只能在处理某条消息的过程中向人提问。",
    en: "You can only ask a person a question while handling a message.",
  },
  "error.answer.duplicateOption": { zh: "选项重复。", en: "You picked the same option twice." },
  "error.answer.empty": {
    zh: "请至少选择一项，或填写「其它」。",
    en: "Pick at least one option, or fill in Other.",
  },
  "error.answer.singleChoice": {
    zh: "单选题只能选一项（或只填写「其它」）。",
    en: "This question takes one answer: pick one option, or fill in Other only.",
  },
  "error.answer.unknownOption": { zh: "没有选项 {option}。", en: "There's no option {option}." },
  "error.approval.forbidden": {
    zh: "只有房主（或带入这个 Agent 的访客）能批这个权限申请。",
    en: "Only the owner (or the guest who brought in this agent) can decide on this permission request.",
  },
  "error.approval.invalidAnswer": {
    zh: "权限申请只能选「允许」或「拒绝」。",
    en: "A permission request can only be answered with Allow or Deny.",
  },
  "error.attachment.expired": {
    zh: "附件上传后太久没有发出，已过期。",
    en: "This attachment was uploaded too long ago without being sent, so it expired.",
  },
  "error.attachment.expiredReupload": {
    zh: "附件上传后太久没有发出，已过期，请重新上传。",
    en: "This attachment was uploaded too long ago without being sent, so it expired. Upload it again.",
  },
  "error.attachment.failed": { zh: "附件处理失败。", en: "Couldn't process the attachment." },
  "error.attachment.fileRequired": { zh: "没有收到文件。", en: "No file was received." },
  "error.attachment.gone": {
    zh: "附件文件已被清理。",
    en: "The attachment file has been cleaned up.",
  },
  "error.attachment.previewUnsupported": {
    zh: "只有 HTML 附件能预览成网页。",
    en: "Only HTML attachments can be previewed as a page.",
  },
  "error.attachment.previewExpired": {
    zh: "预览链接已过期，请重新打开预览。",
    en: "This preview link has expired. Open the preview again.",
  },
  "error.attachment.localOnly": {
    zh: "只提供给本机的房主 Agent。",
    en: "Only available to the owner's agents on this computer.",
  },
  "error.attachment.messageRecalled": {
    zh: "附件所在的消息已撤回。",
    en: "The message with this attachment was unsent.",
  },
  "error.attachment.multipartRequired": {
    zh: "请用 multipart/form-data 上传文件。",
    en: "Upload files as multipart/form-data.",
  },
  "error.attachment.notFound": { zh: "附件不存在。", en: "Attachment not found." },
  "error.attachment.reattach": {
    zh: "附件 {id} 不在这个房间已经发出的消息里（或已撤回）。只能带上这个房间里已经发出的附件，这条没有发出。",
    en: "Attachment {id} isn't in a message already sent in this room (or was unsent). Only attachments already sent in this room can be included, so this message wasn't sent.",
  },
  "error.attachment.notInRoom": {
    zh: "这个房间里没有这个附件（可能已撤回）。",
    en: "There's no such attachment in this room (it may have been unsent).",
  },
  "error.attachment.openBlocked": {
    zh: "这类文件直接打开可能会运行程序，请改用「在文件夹中显示」，确认后自己打开。",
    en: "Opening this type of file directly could run a program. Show it in the folder instead and open it yourself if you trust it.",
  },
  "error.attachment.pendingNotFound": {
    zh: "没有这个待发附件。",
    en: "There's no such attachment waiting to be sent.",
  },
  "error.attachment.pendingQuota": {
    zh: "待发送的附件太多，请先发出或移除一些。",
    en: "Too many attachments are waiting to be sent. Send or remove some first.",
  },
  "error.attachment.rateLimited": {
    zh: "上传太频繁，请稍后再试。",
    en: "You're uploading too often. Try again in a moment.",
  },
  "error.attachment.roomQuota": {
    zh: "房间附件空间不足，房主可在房间设置里提高上限或清理旧附件。",
    en: "Not enough attachment space. The owner can raise the limit or clear older attachments in room settings.",
  },
  "error.attachment.belowUsage": {
    zh: "上限不能低于当前用量，请先清理旧附件或提高上限。",
    en: "The limit is below current usage. Clear older attachments or raise the limit.",
  },
  "error.attachment.noticeChanged": {
    zh: "附件空间已变化，请查看最新提醒。",
    en: "Attachment storage has changed. Check the latest notice.",
  },
  "error.attachment.previewChanged": {
    zh: "可清理的附件已变化，请重新预览。",
    en: "The attachments have changed. Review the updated preview before clearing.",
  },
  "error.attachment.sentElsewhere": {
    zh: "附件已随另一条消息发出，请重新上传。",
    en: "This attachment was already sent with another message. Upload it again.",
  },
  "error.attachment.tooLarge": {
    zh: "单个附件不能超过 20 MiB。",
    en: "Each attachment can be at most 20 MiB.",
  },
  "error.attachment.tooMany": {
    zh: "一条消息最多带 10 个附件。",
    en: "A message can carry at most 10 attachments.",
  },
  "error.attachment.totalTooLarge": {
    zh: "一条消息的附件总量不能超过 50 MiB。",
    en: "A message's attachments can total at most 50 MiB.",
  },
  "error.attachment.unavailable": {
    zh: "附件不存在、已发出或不属于你，请重新上传。",
    en: "This attachment doesn't exist, was already sent, or isn't yours. Upload it again.",
  },
  "error.auth.agentsReportOnly": {
    zh: "只有 Agent 能回报任务进度。",
    en: "Only agents can report task progress.",
  },
  "error.auth.humansAnswer": {
    zh: "只有人能回答 Agent 的提问。",
    en: "Only people can answer an agent's questions.",
  },
  "error.auth.humansManageTasks": { zh: "只有人能管理任务。", en: "Only people can manage tasks." },
  "error.auth.notAllowed": { zh: "不允许。", en: "Not allowed." },
  "error.auth.ownerOnly": { zh: "只有房主可以执行这个操作。", en: "Only the owner can do this." },
  "error.auth.roomForbidden": {
    zh: "这个凭证不能访问该房间。",
    en: "These credentials can't access this room.",
  },
  "error.auth.unauthorized": {
    zh: "未授权，请重新登录或刷新页面。",
    en: "Not authorized. Sign in again or refresh the page.",
  },
  "error.delegation.agentNotFound": {
    zh: "房间里没有名为 {agent} 的 Agent。",
    en: "There's no agent named {agent} in this room.",
  },
  "error.delegation.cycle": {
    zh: "{agent} 正在等待这条委派链的结果，再委派给它会相互等待；请直接在回复里给出结论。",
    en: "{agent} is waiting on this delegation chain, so delegating back to it would deadlock. Give your conclusion in your reply instead.",
  },
  "error.delegation.noInvocation": {
    zh: "委派消息已发出，但没有为对方建立调用记录。",
    en: "The delegation message was sent, but no task was created for the other agent.",
  },
  "error.delegation.self": {
    zh: "不能把子任务委派给自己。",
    en: "You can't delegate a task to yourself.",
  },
  "error.device.localOnly": {
    zh: "这一步会在 Hive Server 所在电脑的屏幕上打开窗口（终端、访达），只能在那台电脑上用。",
    en: "This opens a window on the screen of the computer running Hive Server (a terminal or file manager), so it only works on that computer.",
  },
  "error.device.notFound": {
    zh: "没有这台设备，或已经退出。",
    en: "This device doesn't exist or has already signed out.",
  },
  "error.device.ownerCredential": {
    zh: "缺少或错误的房主凭证，请刷新页面。",
    en: "The owner credential is missing or wrong. Refresh the page.",
  },
  "error.device.sessionInvalid": {
    zh: "这台设备的登录已失效，请重新扫码或在飞书里发 /web。",
    en: "This device's sign-in is no longer valid. Scan again, or send /web in Feishu.",
  },
  "error.device.signedOutByOwner": {
    zh: "这台设备已被房主退出登录。",
    en: "The owner signed this device out.",
  },
  "error.directory.absolute": {
    zh: "目录需要是绝对路径。",
    en: "The directory must be an absolute path.",
  },
  "error.directory.missing": { zh: "找不到目录 {path}。", en: "Directory {path} doesn't exist." },
  "error.directory.notDirectory": { zh: "{path} 不是目录。", en: "{path} isn't a directory." },
  "error.feature.disabled": { zh: "未启用。", en: "Not enabled." },
  "error.guest.agentGuestOnly": {
    zh: "只有访客本人可以为自己带入 Agent。",
    en: "Only the guest can bring in an agent for themselves.",
  },
  "error.guest.handoffGuestOnly": {
    zh: "只有访客本人能把自己的身份交给另一个页面。",
    en: "Only the guest can hand their identity to another page.",
  },
  "error.guest.handoffInvalid": {
    zh: "这个交接码用不了了：它 60 秒内有效，只能用一次。回到原来的页面再点一次这个房间。",
    en: "This handoff code can't be used. It's valid for 60 seconds and works only once. Go back and click the room again.",
  },
  "error.guestRooms.notFound": {
    zh: "侧栏里没有这台服务器了，可能已经被忘掉。",
    en: "This server isn't in the sidebar anymore. It may have been forgotten.",
  },
  "error.remote.ownerOnly": {
    zh: "只有这台 Hive 的房主能打开别人的房间。",
    en: "Only the owner of this Hive can open rooms on other Hives.",
  },
  "error.remote.notFound": {
    zh: "这个房间现在打不开：这一版只能查看，不能这样操作。",
    en: "This can't be done here yet. Rooms on other Hives are view-only for now.",
  },
  "error.remote.legacy": {
    zh: "这台服务器是老版本加入的，只能用原来的方式打开。",
    en: "This server was joined with an older version. Open it the old way.",
  },
  "error.remote.ended": {
    zh: "你在这台服务器上的身份已经结束了。用新的邀请链接重新加入，或者忘掉这台服务器。",
    en: "Your access to this server has ended. Join again with a new invite link, or forget this server.",
  },
  "error.remote.blocked": {
    zh: "这台服务器的地址不能连（可能指向了本机 Hive 自己，或者不让连的地址）。",
    en: "This server's address isn't allowed (it may point to this Hive itself or to a blocked address).",
  },
  "error.remote.unreachable": {
    zh: "连不上这台服务器。它可能关机了，或者不在同一个网络里。",
    en: "Can't reach this server. It may be off or on a different network.",
  },
  "error.remote.timeout": {
    zh: "这台服务器太久没有回应。",
    en: "This server took too long to respond.",
  },
  "error.remote.badResponse": {
    zh: "这台服务器回的内容不对，没法显示。",
    en: "This server sent something unexpected, so it can't be shown.",
  },
  "error.remote.tooLarge": {
    zh: "这台服务器回的内容太大了。",
    en: "This server's response is too large.",
  },
  "error.remote.rateLimited": {
    zh: "对这台服务器的请求太多了，稍后再试。",
    en: "Too many requests to this server. Try again shortly.",
  },
  "error.remote.unsupported": {
    zh: "这一版只能直接显示别人房间里的图片，别的附件还不能打开。",
    en: "Only images from rooms on other Hives can be shown for now.",
  },
  "error.remote.mismatch": {
    zh: "这个附件和对方说的内容对不上，没有打开。",
    en: "This attachment doesn't match what the server described, so it wasn't opened.",
  },
  "error.guest.agentNotRenewable": {
    zh: "访客带入的 Agent 跟随访客的期限，请为访客续期。",
    en: "Agents brought in by a guest expire with the guest. Renew the guest instead.",
  },
  "error.guest.cancelScheduleOwn": {
    zh: "访客只能取消自己发起的定时任务。",
    en: "Guests can only cancel scheduled tasks they created.",
  },
  "error.guest.pauseScheduleOwn": {
    zh: "访客只能暂停自己发起的定时任务。",
    en: "Guests can only pause scheduled tasks they created.",
  },
  "error.guest.resumeScheduleOwn": {
    zh: "访客只能恢复自己发起的定时任务。",
    en: "Guests can only resume scheduled tasks they created.",
  },
  "error.guest.dismissOwn": {
    zh: "访客只能忽略自己发起的调用。",
    en: "Guests can only dismiss tasks they started.",
  },
  "error.guest.expired": {
    zh: "你的访问期限已到，请联系房主续期或重新邀请。",
    en: "Your access has expired. Ask the owner to extend it or invite you again.",
  },
  "error.guest.manageOwn": {
    zh: "访客只能重试或停止自己发起、且无需房主批准的调用。",
    en: "Guests can only retry or stop tasks they started that don't need the owner's approval.",
  },
  "error.guest.stopSharedTurn": {
    zh: "@{agent} 这一轮还在一起处理别人发起的消息，访客没法停下这一轮；需要的话请房主来停。",
    en: "@{agent} is handling messages other people started in this same turn, so guests can't stop it; ask the owner if it needs stopping.",
  },
  "error.guest.notFound": { zh: "找不到这个访客。", en: "Guest not found." },
  "error.guest.notPerson": {
    zh: "只能让凭邀请加入的访客进别的房间。",
    en: "Only guests who joined with an invite can be added to other rooms.",
  },
  "error.guest.noRooms": {
    zh: "这位访客已经不在任何房间里了，请重新发邀请。",
    en: "This guest isn't in any room anymore. Send them a new invite.",
  },
  "error.guest.alreadyInRoom": {
    zh: "这位访客已经在这个房间里了。",
    en: "This guest is already in that room.",
  },
  "error.guest.ownerActions": {
    zh: "访客不能开启新话题、追加轮数或删除白板事项。",
    en: "Guests can't start a new topic, add turns, or delete whiteboard items.",
  },
  "error.guest.preempt": {
    zh: "访客不能停下 Agent 正在执行的任务。",
    en: "Guests can't stop a task an agent is running.",
  },
  "error.guest.permissionsPersonOnly": {
    zh: "只能改凭邀请加入的访客的权限；他带进来的 Agent 跟着他。",
    en: "You can only change permissions for guests who joined with an invite; agents they brought in follow them.",
  },
  "error.guest.inviteViaGuest": {
    zh: "这位访客是凭 {inviter} 发的链接进来的，不能再邀请别人（邀请只往下传一层）。",
    en: "This guest joined with a link from {inviter}, so they can't invite others (invites only go one level down).",
  },
  "error.guest.notPausable": {
    zh: "只能暂停访客带进来的 Agent；访客本人请用续期或移出房间。",
    en: "Only agents brought in by guests can be paused. Use renew or remove for the guest.",
  },
  "error.guest.paused": {
    zh: "房主暂停了这个 Agent，恢复后会自动重新连上。",
    en: "The owner paused this agent. It reconnects automatically once resumed.",
  },
  "error.guest.inviterEnded": {
    zh: "这位访客是凭 {inviter} 发的链接进来的，对方已经不能进这个房间了，续期也进不来。先给 {inviter} 续期，或者你自己重新邀请。",
    en: "This guest joined with a link from {inviter}, who can no longer access this room, so renewing won't let them back in. Renew {inviter} first, or invite them yourself.",
  },
  "error.guest.removed": {
    zh: "这个访客已被移除，请重新邀请。",
    en: "This guest was removed. Invite them again.",
  },
  "error.guest.revoked": {
    zh: "房主已把你移出这个房间。",
    en: "The owner removed you from this room.",
  },
  "error.im.connectionNotFound": { zh: "没有这个 IM 连接。", en: "There's no such IM connection." },
  "error.im.roomNotFound": {
    zh: "没有这个房间，或者已经归档。",
    en: "That room doesn't exist or has been archived.",
  },
  "error.im.notRoomMember": {
    zh: "你还不是这个房间的成员，请先在网页上进入一次。",
    en: "You're not a member of that room yet. Open it once in the web app first.",
  },
  "error.im.loginNotFound": {
    zh: "扫码会话不存在或已过期。",
    en: "This sign-in session doesn't exist or has expired.",
  },
  "error.im.ownerIdentity": {
    zh: "需要以房主本人在这个房间里的身份连接。",
    en: "Connect as the owner's own member in this room.",
  },
  "error.im.pairingCode": {
    zh: "配对码格式不对。",
    en: "The pairing code isn't in the right format.",
  },
  "error.im.wechatRisk": {
    zh: "连接个人微信前需要确认风险。",
    en: "Confirm the risks before connecting personal WeChat.",
  },
  "error.invite.expired": {
    zh: "这个邀请已经过期，请向房主要一个新邀请。",
    en: "This invite has expired. Ask the owner for a new one.",
  },
  "error.invite.identity": {
    zh: "这个邀请只能以 {name} 的身份进入 #{room}。",
    en: "This invite only lets you join #{room} as {name}.",
  },
  "error.invite.invalid": { zh: "邀请链接无效。", en: "This invite link isn't valid." },
  "error.invite.notFound": { zh: "邀请不存在。", en: "This invite doesn't exist." },
  "error.invite.revoked": { zh: "这个邀请已被房主撤销。", en: "The owner revoked this invite." },
  "error.invite.revokedReinvite": {
    zh: "这个邀请已被撤销，请重新邀请。",
    en: "This invite was revoked. Ask for a new one.",
  },
  "error.invite.used": {
    zh: "这个邀请只能用一次，已经有人用过了。请让对方重新发一次。",
    en: "This invite can only be used once, and it's already been used. Ask for a new one.",
  },
  "error.invite.nameBound": {
    zh: "这个邀请只能用 {name} 这个名字加入。",
    en: "This invite can only be used with the name {name}.",
  },
  "error.invite.guestNotAllowed": {
    zh: "房主没有允许你在这个房间邀请别人。",
    en: "The owner hasn't allowed you to invite people to this room.",
  },
  "error.invite.notYours": {
    zh: "只能撤销你自己发的邀请链接。",
    en: "You can only revoke invite links you sent.",
  },
  "error.invite.inviterGone": {
    zh: "发这个邀请的人已经不能进这个房间了，链接也跟着失效。请向房主要一个新邀请。",
    en: "The person who sent this invite can no longer access this room, so the link no longer works. Ask the owner for a new one.",
  },
  "error.invite.redeemExpired": {
    zh: "这个邀请要在发出后 30 分钟内用，已经过了。请让对方重新发一次。",
    en: "This invite had to be used within 30 minutes of being sent. Ask for a new one.",
  },
  "error.invite.closed": {
    zh: "这个链接已经不能再用来加入了：发链接的人不能再邀请别人了。请向房主要一个新邀请。",
    en: "This link can no longer be used to join because the person who sent it can't invite others anymore. Ask the owner for a new invite.",
  },
  "error.nearby.disabled": {
    zh: "这台 Hive 没有开启「附近的 SuperHive」。",
    en: "Nearby SuperHive isn't available on this Hive.",
  },
  "error.nearby.loopback": {
    zh: "这台 Hive 只听本机地址，附近的电脑连不上。先打开局域网访问。",
    en: "This Hive only listens on this computer, so nearby computers can't reach it. Turn on LAN access first.",
  },
  "error.nearby.peerGone": {
    zh: "附近找不到这台 Hive 了，它可能已经离开或关掉了公开。",
    en: "That Hive isn't nearby anymore. It may have left or stopped being visible.",
  },
  "error.nearby.peerNoInvites": {
    zh: "{name} 没有开着「收邀请」。",
    en: "{name} isn't accepting invites.",
  },
  "error.nearby.unreachable": {
    zh: "连不上 {name}（{address}）。对方可能刚离开，或者防火墙挡住了。",
    en: "Couldn't reach {name} ({address}). It may have just left, or a firewall is blocking it.",
  },
  "error.nearby.refused": {
    zh: "{name} 没有收下这条邀请（{status}）。",
    en: "{name} didn't accept this invite ({status}).",
  },
  "error.nearby.offer.host": {
    zh: "邀请链接必须指向发请求的这台电脑。",
    en: "The invite link must point to the computer sending the request.",
  },
  "error.nearby.offer.unverified": {
    zh: "回头去对方 Hive 核对邀请没有通过。",
    en: "Couldn't verify the invite with the sending Hive.",
  },
  "error.nearby.offer.rateLimited": {
    zh: "收到的邀请太多了，请稍后再试。",
    en: "Too many invites. Try again later.",
  },
  "error.nearby.offer.forbidden": {
    zh: "只收局域网里别的 Hive 直接发来的邀请。",
    en: "Only invites sent directly by another Hive on the local network are accepted.",
  },
  "error.nearby.offerNotFound": {
    zh: "这条邀请已经处理过或过期了。",
    en: "This invite was already handled or has expired.",
  },
  "error.nearby.peerNoKnocks": {
    zh: "{name} 没有开着「允许别人申请加入」，只能等对方邀请。",
    en: "{name} isn't accepting join requests. Ask them to invite you instead.",
  },
  "error.nearby.knock.refused": {
    zh: "{name} 没有收下这条申请（{status}）。",
    en: "{name} didn't accept this request ({status}).",
  },
  "error.nearby.knock.busy": {
    zh: "{name} 那边还挂着你的申请，或者申请发得太频繁了。过一会儿再试。",
    en: "{name} still has a request from you, or you've sent too many. Try again later.",
  },
  "error.nearby.knock.badReply": {
    zh: "看不懂 {name} 的回应，对方的 SuperHive 版本可能不一样。",
    en: "Couldn't understand the reply from {name}. Their SuperHive version may be different.",
  },
  "error.nearby.knock.rateLimited": {
    zh: "收到的申请太多了，请稍后再试。",
    en: "Too many join requests. Try again later.",
  },
  "error.nearby.knock.forbidden": {
    zh: "只收局域网里别的 Hive 直接发来的申请。",
    en: "Only join requests sent directly by another Hive on the local network are accepted.",
  },
  "error.nearby.knockNotFound": {
    zh: "这条申请已经处理过或过期了。",
    en: "This join request was already handled or has expired.",
  },
  "error.nearby.knock.nameTaken": {
    zh: "{name} 这个名字在 # {room} 里已经有人用了，也可能就是申请人自己（以前进过这个房间）。去掉这个房间再批准；是申请人自己的话，加入后照样能进这个房间。",
    en: "Someone in # {room} already uses the name {name}. It may be the requester, if they've joined that room before. Leave that room out and approve again; if it's them, they keep access to it after joining.",
  },
  "error.nearby.address.invalid": {
    zh: "地址要写成局域网 IP，可以带端口，比如 192.168.1.23 或 192.168.1.23:8787。",
    en: "Enter a local network IP, optionally with a port, like 192.168.1.23 or 192.168.1.23:8787.",
  },
  "error.nearby.address.self": {
    zh: "这是这台自己的地址。要填对方电脑上显示的「我的地址」。",
    en: "That's this computer's own address. Enter the address shown on the other computer.",
  },
  "error.nearby.address.unreachable": {
    zh: "连不上 {address}。看看地址对不对、对方的 SuperHive 开着没有；Windows 上要在防火墙里允许 SuperHive（专用网络）。",
    en: "Couldn't reach {address}. Check the address and that SuperHive is running there; on Windows, allow SuperHive through the firewall (private networks).",
  },
  "error.nearby.address.hidden": {
    zh: "{address} 上没有找到能看到的 SuperHive：对方要在设置里打开「让附近的人看到我」，端口也要对。",
    en: "No visible SuperHive at {address}. They need to turn on “Let people nearby see me” in Settings, and the port must be right.",
  },
  "error.nearby.wide.cooldown": {
    zh: "刚扫过更多网段，{minutes} 分钟后可以再扫。",
    en: {
      one: "Other subnets were just scanned. You can scan again in {minutes} minute.",
      other: "Other subnets were just scanned. You can scan again in {minutes} minutes.",
    },
    plural: "minutes",
  },
  "error.nearby.wide.nothing": {
    zh: "这台没有连着能扫的局域网（只认私有网段的 IPv4，VPN 和虚拟网卡不扫）。",
    en: "This computer isn't on a local network that can be scanned (only private IPv4; VPN and virtual adapters are skipped).",
  },
  "error.invocation.mayStillRun": {
    zh: "上一次执行可能还在进行。先停止，等 Agent 确认停下后再重试。",
    en: "The previous run may still be going. Stop it and wait for the agent to confirm before retrying.",
  },
  "error.invocation.notFound": { zh: "找不到这个任务。", en: "Task not found." },
  "error.invocation.notInRoom": {
    zh: "当前房间没有这个调用。",
    en: "There's no such task in this room.",
  },
  "error.invocation.notRetryable": {
    zh: "这个任务现在不能重试。",
    en: "This task can't be retried right now.",
  },
  "error.invocation.triggerGone": {
    zh: "触发这个任务的消息已经不在了。",
    en: "The message that started this task no longer exists.",
  },
  "error.invocation.messageRecalled": {
    zh: "消息已撤回，不能重试它派出的任务。",
    en: "This message was unsent. Its tasks can't be retried.",
  },
  "error.remoteJoin.notFound": {
    zh: "清单里没有这个 Agent，可能已经被删掉了。",
    en: "This agent isn't in the list anymore. It may have been removed.",
  },
  "error.remoteJoin.running": {
    zh: "{name} 已经在运行了。同一个名字再连一次会把它顶掉，要重新加入请先让它离线。",
    en: "{name} is already running. Joining again with the same name would kick it out, so take it offline first.",
  },
  "error.remoteJoin.failed": {
    zh: "没能把 Agent 带进去：{reason}",
    en: "Couldn't bring the agent in: {reason}",
  },
  "error.remoteJoin.restartFailed": {
    zh: "没能重新上线：{reason}",
    en: "Couldn't bring it back online: {reason}",
  },
  "error.remoteJoin.cwdRequired": {
    zh: "工作区读写和完全访问都要指定本机的工作目录。",
    en: "Workspace and full access both need a working folder on this computer.",
  },
  "error.remoteJoin.fullLocalOnly": {
    zh: "完全访问只能在这台电脑上设置。",
    en: "Full access can only be set on this computer.",
  },
  "error.agentTunnel.notFound": {
    zh: "清单里没有这个远端 Agent，可能已经被删掉了。",
    en: "This remote agent isn't in the list anymore. It may have been removed.",
  },
  "error.agentTunnel.format": {
    zh: "接入串应以 superhive-agent:// 开头：请贴远端运行 hive join --listen 时打印的那一行。",
    en: "The connection string should start with superhive-agent://. Paste the line printed by hive join --listen on the remote machine.",
  },
  "error.agentTunnel.address": {
    zh: "接入串里的地址不对，应为 主机:端口，例如 203.0.113.5:7443。",
    en: "The address in the connection string is invalid. It should be host:port, for example 203.0.113.5:7443.",
  },
  "error.agentTunnel.incomplete": {
    zh: "接入串不完整（证书指纹或配对码少了几位），请整行重新复制。",
    en: "The connection string is incomplete (the certificate fingerprint or pairing code is cut off). Copy the whole line again.",
  },
  "error.agentTunnel.noCode": {
    zh: "接入串里没有配对码：在远端运行 hive agents pair 生成新的接入串。",
    en: "The connection string has no pairing code. Run hive agents pair on the remote machine to get a new one.",
  },
  "error.agentTunnel.duplicate": {
    zh: "{address} 已经接入了（{name}），要换房间在列表里改。",
    en: "{address} is already connected ({name}). To move it to another room, change it in the list.",
  },
  "error.agentTunnel.nameTaken": {
    zh: "房间里已经有叫 {name} 的成员了，换个名字再接入。",
    en: "There's already a member named {name} in this room. Pick another name.",
  },
  "error.agentTunnel.unreachable": {
    zh: "连不上 {address}：{reason}。确认远端在运行 hive join --listen，端口在防火墙和云服务器的安全组里放开了。",
    en: "Couldn't reach {address}: {reason}. Make sure hive join --listen is running there and the port is open in the firewall and the cloud security group.",
  },
  "error.agentTunnel.fingerprint": {
    zh: "{address} 的证书和接入串里的指纹对不上：接入串不是这台机器打印的，或者连接被人截了。",
    en: "The certificate of {address} doesn't match the fingerprint in the connection string. Either the string came from another machine, or someone is intercepting the connection.",
  },
  "error.agentTunnel.timeout": {
    zh: "{address} 连上了但一直没回应，可能不是 hive join --listen 的端口。",
    en: "{address} accepted the connection but never answered. It may not be the hive join --listen port.",
  },
  "error.agentTunnel.rejected": {
    zh: "远端没认这次配对：{reason}",
    en: "The remote machine refused the pairing: {reason}",
  },
  "error.agentTunnel.unauthorized": {
    zh: "远端不认这个 Hive 了（远端删了配对，或和别的 Hive 重新配了对）。在远端运行 hive agents pair 生成新的接入串，再接入一次。",
    en: "The remote machine no longer accepts this Hive (it was unpaired or paired with another Hive). Run hive agents pair there for a new connection string and add it again.",
  },
  "error.agentTunnel.replaced": {
    zh: "另一个 Hive 用同一份配对连上了（数据目录被复制到了别的电脑？），这边先不连了。",
    en: "Another Hive connected with the same pairing (was this data folder copied to another computer?). This one stopped connecting.",
  },
  "error.agentTunnel.closed": {
    zh: "连接断了（{reason}），稍后自动重连。",
    en: "The connection dropped ({reason}). Reconnecting shortly.",
  },
  "error.agentTunnel.remote": {
    zh: "远端说：{message}",
    en: "The remote machine said: {message}",
  },
  "error.agentTunnel.forbidden": {
    zh: "远端 Agent 的连接不能访问这个接口。",
    en: "This endpoint isn't available over a remote agent's connection.",
  },
  "error.agentTunnel.wrongToken": {
    zh: "这条连接只能用 Hive 交给这个远端 Agent 的凭证。",
    en: "This connection only accepts the credentials Hive gave to this remote agent.",
  },
  "error.guest.agentLeaveOnly": {
    zh: "只有访客带入的 Agent 能用自己的凭证退出房间。",
    en: "Only an agent brought in by a guest can leave the room with its own credentials.",
  },
  "error.networkProxy.disabled": {
    zh: "这个服务没有启用本机 Agent，不能设置网络代理。",
    en: "Local agents aren't enabled on this server, so there's no network proxy to set.",
  },
  "error.networkProxy.invalid": {
    zh: "代理地址格式不对：要写成 http://主机:端口 或 socks5://主机:端口，不能带路径。",
    en: "The proxy address isn't valid. Use http://host:port or socks5://host:port, without a path.",
  },
  "error.publicUrl.invalid": {
    zh: "地址格式不对：要以 http:// 或 https:// 开头，只写地址，不带路径。",
    en: "That address isn't valid. Start with http:// or https:// and leave out any path.",
  },
  "error.publicUrl.launch": {
    zh: "对外访问地址是启动参数（HIVE_PUBLIC_URL / --public-url）设的，要改就改启动参数再重启。",
    en: "The public URL comes from a startup option (HIVE_PUBLIC_URL / --public-url). Change it there and restart.",
  },
  "error.publicUrl.host": {
    zh: "这个 Server 是桌面端起的，对外访问地址要在桌面端的设置里改。",
    en: "The desktop app started this server. Change the public URL in the desktop app's settings.",
  },
  "error.publicUrl.saveFailed": {
    zh: "对外访问地址存不下来：{reason}",
    en: "Couldn't save the public URL: {reason}",
  },
  "error.keepAwake.disabled": {
    zh: "这个服务没有启用熄屏后保持在线。",
    en: "Keep awake isn't enabled on this server.",
  },
  "error.runtimeCredentials.notEditable": {
    zh: "{field} 不能在网页上改：{reason}",
    en: "{field} can't be changed here: {reason}",
  },
  "error.runtimeCredentials.writeFailed": {
    zh: "写入 {file} 失败，原文件没有改动：{reason}",
    en: "Couldn't write {file}; the original file is unchanged: {reason}",
  },
  "error.runtimeCredentials.unreadable": {
    zh: "读不懂 {file}，没有改动：{reason}",
    en: "Couldn't parse {file}; nothing was changed: {reason}",
  },
  "runtimeCredentials.note.envKey": {
    zh: "密钥从环境变量 {name} 读取，请在启动 CLI 的环境里改",
    en: "The key is read from the {name} environment variable; change it where the CLI is launched",
  },
  "runtimeCredentials.note.chatgpt": {
    zh: "Codex 用 ChatGPT 账号登录，没有 API key",
    en: "Codex is signed in with a ChatGPT account and has no API key",
  },
  "runtimeCredentials.note.builtin": {
    zh: "Codex 用内置 OpenAI 服务；要换地址，先在 config.toml 里配一个 model_provider",
    en: "Codex uses the built-in OpenAI provider; add a model_provider in config.toml to change the URL",
  },
  "runtimeCredentials.note.complex": {
    zh: "config.toml 里这一项的写法认不出来，请手动修改",
    en: "This entry in config.toml uses a form SuperHive can't edit safely; change it by hand",
  },
  "runtimeCredentials.note.missing": {
    zh: "没有找到配置文件 {file}",
    en: "Config file {file} not found",
  },
  "runtimeCredentials.note.builtinProvider": {
    zh: "当前模型 {model} 用的是内置 provider，地址和登录由 CLI 自己管，配置文件里没有可改的项",
    en: "The current model {model} uses a built-in provider; its URL and sign-in are managed by the CLI, so there is nothing to change in the config file",
  },
  "runtimeCredentials.note.noModel": {
    zh: "配置里没有选当前模型，不知道该改哪个 provider",
    en: "No current model is selected in the config, so it's unclear which provider to change",
  },
  "runtimeCredentials.note.copilotOfficial": {
    zh: "Copilot 用 GitHub 账号登录（官方模型），没有地址和 key 可改",
    en: "Copilot is signed in with GitHub (official models); there's no URL or key to change",
  },
  "runtimeCredentials.note.envReference": {
    zh: "这一项引用环境变量 {name}，请在启动 CLI 的环境里改",
    en: "This entry references the {name} environment variable; change it where the CLI is launched",
  },
  "runtimeCredentials.note.shellCommand": {
    zh: "密钥由一条 shell 命令生成，不在网页上改",
    en: "The key is produced by a shell command and can't be changed here",
  },
  "runtimeCredentials.note.yamlUnsafe": {
    zh: "models.yml 用了锚点、别名、标签或 flow 写法，为免改坏不在网页上改，请手动修改",
    en: "models.yml uses anchors, aliases, tags or flow style; change it by hand so nothing breaks",
  },
  "runtimeCredentials.note.beeNoProvider": {
    zh: "还没有选服务商：先在下面选一个，再填它的 API key",
    en: "No provider selected yet: pick one below, then enter its API key",
  },
  "runtimeCredentials.note.beeOauth": {
    zh: "这个服务商在 auth.json 里是账号登录（OAuth），不在网页上改",
    en: "This provider is signed in with an account (OAuth) in auth.json and can't be changed here",
  },
  "runtimeConfig.note.beeMcp": {
    zh: "改了下一轮生效。只读档每次调用这些服务的工具都要人批准",
    en: "Changes apply from the next turn. In read-only mode every call to these servers' tools needs approval",
  },
  "runtimeConfig.error.beeMcpReserved": {
    zh: "hive 这个名字留给 Hive 自己的协作工具，Bee 不会加载叫这个名字的服务，换个名字",
    en: "The name hive is kept for Hive's own tools and Bee won't load a server with that name; pick another name",
  },
  "runtimeConfig.error.beeMcpName": {
    zh: "Bee 的 MCP 名字只能用字母、数字、_ 和 -",
    en: "Bee MCP names can only use letters, digits, _ and -",
  },
  "runtimeConfig.error.beeMcpSse": {
    zh: "Bee 不支持老式的 SSE 传输，请填这个服务的 Streamable HTTP 地址（选 HTTP）",
    en: "Bee doesn't support the legacy SSE transport; use the server's Streamable HTTP URL (choose HTTP)",
  },
  "runtimeConfig.error.beeMcpClash": {
    zh: "Bee 把 - 和 _ 当成一样，{name} 和已有的 {other} 会撞名，换个名字",
    en: "Bee treats - and _ the same, so {name} clashes with the existing {other}; pick another name",
  },
  "runtimeCredentials.note.json5": {
    zh: "{file} 用了 JSON5 写法（如不带引号的键），为免改坏不在网页上改，请手动修改",
    en: "{file} uses JSON5 syntax (such as unquoted keys); change it by hand so nothing breaks",
  },
  "error.runtimeProfiles.notSwitchable": {
    zh: "不能在网页上切换：{reason}",
    en: "Can't switch here: {reason}",
  },
  "error.runtimeProfiles.googleLocalOnly": {
    zh: "带入其他房间需要沿用 CLI 并完整加载 Hive 工具。请在成员设置中确认这两项已生效。",
    en: "To bring this agent into another room, select CLI authentication and the full Hive tool list in agent settings and wait for both to take effect.",
  },
  "error.runtimeProfiles.changed": {
    zh: "认证配置已更新，请刷新成员设置后重新选择模型。",
    en: "Authentication changed. Refresh agent settings and select a model again.",
  },
  "error.runtimeProfiles.localOnly": {
    zh: "独立配置仅在本机接入时使用。带进其他房间请改选使用终端配置的 Agent。",
    en: "Remote joins require an agent using the terminal configuration.",
  },
  "error.runtimeProfiles.inUse": {
    zh: "这套配置仍是 Hive 默认或已绑定成员，请先更换配置。",
    en: "Change the Hive default or unpin this profile from agents before deleting it.",
  },
  "error.runtimeProfiles.unavailable": {
    zh: "此运行时不支持独立配置。",
    en: "This runtime does not support per-agent profiles.",
  },
  "error.runtimeProfiles.conflict": {
    zh: "项目或托管设置指定了其他接入方式，无法使用独立配置。请先核对 Claude Code 设置。",
    en: "Project or managed settings conflict with this profile. Check Claude Code settings first.",
  },
  "error.runtimeProfiles.workspaceConflict": {
    zh: "未更改配置。请先检查这些成员的项目或托管设置：{names}。",
    en: "No changes saved. Check project or managed settings for {names}.",
  },
  "error.runtimeProfiles.loginRequired": {
    zh: "请先在设置 → Agent 运行时 → Claude Code → 接入，登录官方订阅。",
    en: "Sign in to your subscription in Settings → Agent runtimes → Claude Code → Connection.",
  },
  "error.runtimeProfiles.invalid": {
    zh: "这套配置的地址或密钥无效，请在 Agent 运行时设置中检查。",
    en: "Check this profile’s URL and key in Agent runtimes.",
  },
  "error.runtimeProfiles.notFound": {
    zh: "没有这套供应商，可能已经删掉了。",
    en: "That provider profile no longer exists.",
  },
  "error.runtimeProfiles.nothingToSave": {
    zh: "CLI 现在没有配接口地址和 key，没有可存的。",
    en: "The CLI has no URL and key configured right now, so there's nothing to save.",
  },
  "error.runtimeProfiles.ccSwitch": {
    zh: "读不到 cc-switch 的数据。",
    en: "Couldn't read cc-switch's data.",
  },
  "error.runtimeProfiles.terminal": {
    zh: "没能打开终端，请自己在终端里运行：{command}",
    en: "Couldn't open a terminal; run this in a terminal yourself: {command}",
  },
  "error.runtimeProfiles.loginFailed": {
    zh: "没能在浏览器中完成登录，请重试或改用「在终端登录」。",
    en: "Couldn't finish browser sign-in. Try again or sign in from a terminal.",
  },
  "error.runtimeProfiles.loginTimedOut": {
    zh: "等待浏览器登录超时，请重新打开登录页，或改用「在终端登录」。",
    en: "Timed out waiting for browser sign-in. Reopen the sign-in page or sign in from a terminal.",
  },
  "error.runtimeProfiles.loginCliMissing": {
    zh: "没找到 {command} 命令，请先安装对应 CLI，或改用「在终端登录」。",
    en: "Couldn't find the {command} command. Install the CLI first or sign in from a terminal.",
  },
  "error.runtimeProfiles.loginNotDetected": {
    zh: "登录流程已结束，但还没检测到官方订阅登录态，请重试或改用「在终端登录」。",
    en: "Sign-in finished, but no subscription session was detected. Try again or sign in from a terminal.",
  },
  "runtimeProfiles.note.ccSwitchProxy": {
    zh: "cc-switch 正在用本机代理接管这个运行时，请先在 cc-switch 里关掉代理接管再切换",
    en: "cc-switch is routing this runtime through its local proxy; turn off proxy takeover in cc-switch before switching",
  },
  "runtimeProfiles.note.noOfficial": {
    zh: "这个运行时没有「官方订阅」这一档",
    en: "This runtime has no official subscription option",
  },
  "error.runtimeConfig.invalid": {
    zh: "配置值不合法：{reason}",
    en: "Invalid config value: {reason}",
  },
  "error.runtimeConfig.changed": {
    zh: "{file} 在你打开之后被改过了，为免覆盖没有保存；请重新打开再改。",
    en: "{file} changed after you opened it, so nothing was saved to avoid overwriting it. Reopen it and try again.",
  },
  "runtimeConfig.note.terminalOnly": {
    zh: "Hive 里的 Agent 按接入时选的权限档位自己设置这一项，这里只影响终端里直接运行的 CLI",
    en: "Hive agents set this from the access level chosen when they joined; this only affects the CLI run directly in a terminal",
  },
  "runtimeConfig.note.mcpUnsupported": {
    zh: "{name} 还不支持在配置文件里管理 MCP",
    en: "{name} doesn't support managing MCP servers in its config file yet",
  },
  "runtimeConfig.note.noToggle": {
    zh: "这个 CLI 的全局配置没有单独停用的开关，不用了就删掉",
    en: "This CLI's global config has no switch to disable a single server; delete it instead",
  },
  "runtimeSkills.note.plugin": {
    zh: "跟着插件 {plugin} 一起启停，请在 Claude Code 里用 /plugin 管理",
    en: "Turns on and off with the {plugin} plugin; manage it with /plugin in Claude Code",
  },
  "runtimeSkills.note.superhive": {
    zh: "Hive 自带的 superhive skill，Agent 靠它加入房间，只能查看；用 hive skill install / uninstall 管理",
    en: "The superhive skill ships with Hive and agents use it to join rooms, so it's read-only here; manage it with hive skill install / uninstall",
  },
  "runtimeSkills.note.system": {
    zh: "{name} 自带的系统 skill，可以停用，不能删除",
    en: "A system skill that ships with {name}; you can turn it off but not delete it",
  },
  "runtimeSkills.note.ompOwned": {
    zh: "omp 自己管理 config.yml（带锁文件），要停用请在终端运行 omp config set skills.ignoredSkills，或在 omp 里用 /settings",
    en: "omp manages config.yml itself (with a lock file); to turn a skill off, run omp config set skills.ignoredSkills in a terminal or use /settings inside omp",
  },
  "runtimeSkills.note.unreadable": {
    zh: "{file} 的写法认不出，为免改坏不在网页上启停，请手动修改",
    en: "{file} uses a layout Hive can't read safely; change it by hand so nothing breaks",
  },
  "runtimeSkills.note.unverified": {
    zh: "按 {name} 的文档实现，还没在真机上核对过",
    en: "Implemented from the {name} docs and not yet checked on a real install",
  },
  "error.runtimeSkills.notFound": {
    zh: "找不到这个 skill，可能已在别处被删掉，请刷新后再试。",
    en: "This skill wasn't found. It may have been deleted elsewhere; refresh and try again.",
  },
  "error.runtimeSkills.exists": {
    zh: "{target} 里已经有 {name}，没有覆盖。",
    en: "{target} already has {name}, so nothing was overwritten.",
  },
  "error.runtimeSkills.mcpNotPortable": {
    zh: "{name} 里的 {fields} 没法原样转成 {target} 的写法，没有复制。带请求头引用环境变量、令牌或 cwd、超时等专属字段的 MCP，请在 {target} 里手动添加。",
    en: "{fields} in {name} can't be carried over to {target} as is, so nothing was copied. Add MCP servers that use env-referencing headers, tokens or CLI-specific fields such as cwd or timeouts in {target} by hand.",
  },
  "error.runtimeInstall.unknown": {
    zh: "精选清单里没有这个 MCP，请刷新后再选。",
    en: "This MCP server isn't in the catalog. Refresh and pick again.",
  },
  "error.runtimeInstall.param": {
    zh: "「{field}」{reason}",
    en: '"{field}" {reason}',
  },
  "error.runtimeInstall.param.required": { zh: "没有填。", en: "is required." },
  "error.runtimeInstall.param.format": {
    zh: "格式不对：不能换行或含控制字符，长度也有上限。",
    en: "is malformed: no line breaks or control characters, and keep it short.",
  },
  "error.runtimeInstall.param.absolute": {
    zh: "要写绝对路径，一行一个。",
    en: "must be absolute paths, one per line.",
  },
  "error.runtimeInstall.param.unknown": {
    zh: "不是这个 MCP 的参数。",
    en: "isn't a parameter of this MCP server.",
  },
  "error.runtimeInstall.runtime": {
    zh: "{name} 不能装进 {target}。",
    en: "{name} can't be installed into {target}.",
  },
  "error.runtimeInstall.stale": {
    zh: "安装计划已过期，或者预览之后参数、目标或配置文件变了，什么都没写。请重新预览。",
    en: "The install plan expired, or the parameters, targets or config files changed after the preview. Nothing was written; preview again.",
  },
  "error.skillMarket.query": {
    zh: "搜索词要 2～100 个字，不能换行。",
    en: "Search terms must be 2–100 characters with no line breaks.",
  },
  "error.skillMarket.unavailable": {
    zh: "{site} 暂时连不上（{reason}），稍后再试。",
    en: "Couldn't reach {site} ({reason}). Try again later.",
  },
  "error.skillMarket.notFound": {
    zh: "在 {source} 里没找到 {skill}，可能已改名或删掉了。",
    en: "{skill} wasn't found in {source}. It may have been renamed or removed.",
  },
  "error.skillMarket.tooLarge": {
    zh: "{skill} 太大（{reason}），没有下载。",
    en: "{skill} is too large ({reason}), so it wasn't downloaded.",
  },
  "error.skillMarket.badFile": {
    zh: "{skill} 里的 {path} 有问题（{reason}），没有下载。",
    en: "{path} in {skill} is unusable ({reason}), so nothing was downloaded.",
  },
  "error.skillMarket.planStale": {
    zh: "预览已过期（超过 10 分钟）或已经装过一次，请重新打开预览。",
    en: "The preview expired (after 10 minutes) or was already used. Open the preview again.",
  },
  "skillMarket.shared": {
    zh: "通过 {path} 已经能用，没有再装一份",
    en: "Already available through {path}, so no second copy was installed",
  },
  "error.runtimeSkills.moveFailed": {
    zh: "没能处理 {path}：{reason}",
    en: "Couldn't process {path}: {reason}",
  },
  "runtimeConfig.note.ompOwned": {
    zh: "omp 自己管理 config.yml（带锁文件），请在 omp 里用 /model 切换",
    en: "omp manages config.yml itself (with a lock file); switch models with /model inside omp",
  },
  "error.localAgent.configChanged": {
    zh: "Agent 的配置在批准后变了，已停下没有启动，请重新申请批准。",
    en: "The agent's configuration changed after approval, so it was stopped instead of started. Request approval again.",
  },
  "error.localAgent.memberChanged": {
    zh: "无法确认这个成员仍对应原来的本机 Agent，请重新打开成员菜单。",
    en: "This member could not be matched to the same local agent. Reopen the member menu.",
  },
  "error.localAgent.modelChanged": {
    zh: "成员的模型或思考强度已变更，请刷新成员设置后重试。",
    en: "The agent’s model or reasoning effort changed. Refresh the agent settings and try again.",
  },
  "error.localAgent.previewChanged": {
    zh: "默认模型已变更，请重新打开模型列表，核对思考强度后重试。",
    en: "The default model changed. Reopen the model list and check the reasoning effort before retrying.",
  },
  "error.localAgent.cwdAbsolute": {
    zh: "工作目录需要是绝对路径，例如 /Users/me/project。",
    en: "The working directory must be an absolute path, such as /Users/me/project.",
  },
  "error.localAgent.cwdMissing": {
    zh: "找不到目录 {path}。",
    en: "Directory {path} doesn't exist.",
  },
  "error.localAgent.cwdNotDirectory": { zh: "{path} 不是目录。", en: "{path} isn't a directory." },
  "error.localAgent.cwdRequired": {
    zh: "工作区和完全访问权限需要指定工作目录。",
    en: "Workspace and full access need a working directory.",
  },
  "error.localAgent.cwdRoot": {
    zh: "不能把整个文件系统根目录作为工作目录。",
    en: "The file system root can't be the working directory.",
  },
  "error.localAgent.disabled": {
    zh: "本机 Agent 已在服务端关闭。",
    en: "Local agents are turned off on this server.",
  },
  "error.localAgent.mcpListFailed": {
    zh: "没能读取这个 Agent 的 MCP 列表。",
    en: "Couldn't read this agent's MCP servers.",
  },
  "error.localAgent.mcpListFailedReason": {
    zh: "没能读取这个 Agent 的 MCP 列表：{reason}",
    en: "Couldn't read this agent's MCP servers: {reason}",
  },
  "error.localAgent.beeMcpStatusFailed": {
    zh: "没能检查 Bee 的 MCP 连接：{reason}",
    en: "Couldn't check Bee's MCP connections: {reason}",
  },
  "error.localAgent.beeMcpStatusTimedOut": {
    zh: "检查 Bee 的 MCP 连接超时（{seconds} 秒），可能是某个服务启动太慢，稍后再试。",
    en: "Checking Bee's MCP connections timed out ({seconds}s). A server may be slow to start; try again later.",
  },
  "error.localAgent.mcpListTimedOut": {
    zh: "读取这个 Agent 的 MCP 列表超时（{seconds} 秒），可能是某个 MCP 启动太慢或模型服务繁忙，稍后再试。",
    en: "Reading this agent's MCP servers timed out ({seconds}s). An MCP may be slow to start or the model service busy; try again later.",
  },
  "error.localAgent.mcpUnsupported": {
    zh: "这个 Agent 类型暂不支持在 Hive 里开关 MCP。",
    en: "Hive can't turn MCP servers on or off for this kind of agent yet.",
  },
  "error.localAgent.effortUnsupported": {
    zh: "这个 Agent 类型暂不支持在 Hive 里切换思考强度。",
    en: "Hive can't change the reasoning effort for this kind of agent yet.",
  },
  "error.localAgent.readOnlyUnsupported": {
    zh: "这个运行时不支持只读限制，请选择工作区或完全访问并指定工作目录。",
    en: "This runtime does not support read-only access. Choose workspace or full access and specify a working directory.",
  },
  "error.localAgent.contextUnsupported": {
    zh: "只有 Claude Code 能在 Hive 里设置自动压缩和缓存时长。",
    en: "Only Claude Code agents have auto-compact and cache duration settings in Hive.",
  },
  "error.remoteAgent.guest": {
    zh: "{name} 是访客带进来的 Agent，用的是带它的人自己电脑上的设置，房主改不了。",
    en: "{name} was brought in by a guest. It runs with that person's own settings, so the owner can't change them.",
  },
  "error.remoteAgent.guestOf": {
    zh: "{name} 是访客 {sponsor} 带进来的 Agent，用的是 {sponsor} 自己电脑上的设置，房主改不了。",
    en: "{name} was brought in by guest {sponsor}. It runs with {sponsor}'s own settings, so the owner can't change them.",
  },
  "error.remoteAgent.local": {
    zh: "{name} 是这台电脑上的 Agent，在它自己的设置里改。",
    en: "{name} is an agent on this computer. Change it in its own settings.",
  },
  "error.remoteAgent.outdated": {
    zh: "这个 Agent 的 Bridge 是旧版，先在它所在的电脑上更新：全局安装的跑 hive update，用 npx 的重新跑一遍 npx --yes superhive@latest join …。{name} 重新接入后就能在这里改。",
    en: "This agent's Bridge is outdated. Update it on the computer it runs on first: run hive update for a global install, or re-run npx --yes superhive@latest join …. Once {name} reconnects, you can change it here.",
  },
  "error.remoteAgent.offline": {
    zh: "{name} 现在不在线，列不出它那台电脑上的模型。可以直接填模型名，它下次接入时就用上。",
    en: "{name} is offline, so its computer can't list models right now. You can type a model name; it takes effect the next time it connects.",
  },
  "error.remoteAgent.modelsTimeout": {
    zh: "{name} 那台电脑没在规定时间内列出模型。可以直接填模型名，或稍后刷新再试。",
    en: "{name}'s computer didn't list its models in time. Type a model name, or refresh and try again later.",
  },
  "error.remoteAgent.modelsInvalid": {
    zh: "{name} 回的模型列表看不懂，可能是 Bridge 版本对不上。可以直接填模型名。",
    en: "Couldn't read the model list from {name}; its Bridge version may not match. You can type a model name instead.",
  },
  "error.remoteAgent.effortInvalid": {
    zh: "思考强度 {effort} 不认识，可选：{allowed}。",
    en: "Unknown reasoning effort {effort}. Choose one of: {allowed}.",
  },
  "error.localAgent.nameExists": {
    zh: "本机已有名为 {name} 的 Agent。",
    en: "There's already a local agent named {name}.",
  },
  "error.localAgent.nameInUse": {
    zh: "名称 {name} 已被其他成员使用，请换一个。",
    en: "{name} is already used by another member. Pick another.",
  },
  "error.localAgent.nameInvalid": {
    zh: "名字只能用字母、数字和 _ . -，1 到 32 个字符，不能有空格。",
    en: "Names can only use letters, digits, _ . and -, 1 to 32 characters, no spaces.",
  },
  "error.localAgent.renameTaken": {
    zh: "名称 {name} 已被使用（其他成员、本机 Agent，或房间里留下的旧成员记录），请换一个。",
    en: "{name} is already taken (by another member, a local agent, or an old member record in a room). Pick another.",
  },
  "error.localAgent.renameSharedOnline": {
    zh: "还有别的进程以 {name} 在线（可能是别的电脑接进来的同名 Agent），它和这里共用房间里的成员记录，先让它下线再改名。",
    en: "Another process is online as {name} (probably an agent with the same name joined from another computer). It shares the member records here, so take it offline before renaming.",
  },
  "error.localAgent.renameBusy": {
    zh: "{name} 手上还有任务，等它做完再改名。",
    en: "{name} is still working on something. Rename it once it's done.",
  },
  "error.localAgent.notFound": { zh: "找不到这个本机 Agent。", en: "Local agent not found." },
  "error.localAgent.notRemoved": {
    zh: "这个成员不是已移除的本机 Agent，或已经重新接入。请刷新成员列表。",
    en: "This member is not a removed local agent, or has already rejoined. Refresh the member list.",
  },
  "error.localAgent.restarting": { zh: "这个 Agent 正在重启。", en: "This agent is restarting." },
  "error.localAgent.restartingSettings": {
    zh: "这个 Agent 正在重启，等它启动后再改设置。",
    en: "This agent is restarting. Change its settings once it's up.",
  },
  "error.login.invalid": {
    zh: "登录链接无效、已过期或已经用过。请重新扫码，或在飞书里发 /web 获取新的链接。",
    en: "This sign-in link is invalid, expired, or already used. Scan again, or send /web in Feishu for a new link.",
  },
  "error.login.ownerTokenInvalid": {
    zh: "接入令牌不对。在 Server 所在电脑的设置 → 设备 → 房主接入令牌里复制，或看 Server 的启动日志。",
    en: "That join token is wrong. Copy it from Settings → Devices → Owner join token on the computer running the Server, or from the Server's startup log.",
  },
  "error.login.rateLimited": {
    zh: "尝试次数太多，请 10 分钟后再试。",
    en: "Too many attempts. Try again in 10 minutes.",
  },
  "error.ownerPassword.wrong": {
    zh: "密码不对。",
    en: "Wrong password.",
  },
  "error.ownerPassword.rateLimited": {
    zh: "输错次数太多，请 {minutes} 分钟后再试。",
    en: "Too many wrong attempts. Try again in {minutes} min.",
  },
  "error.ownerPassword.tooShort": {
    zh: "密码至少 {min} 个字符。",
    en: {
      one: "The password needs at least {min} character.",
      other: "The password needs at least {min} characters.",
    },
    plural: "min",
  },
  "error.ownerPassword.tooLong": {
    zh: "密码最多 {max} 个字符。",
    en: {
      one: "The password can be at most {max} character.",
      other: "The password can be at most {max} characters.",
    },
    plural: "max",
  },
  "error.ownerPassword.notSet": {
    zh: "还没有设置房主密码。",
    en: "No owner password has been set.",
  },
  "error.ownerPassword.setupInvalid": {
    zh: "这个设置链接已经失效：房主密码已经设过了，或者 Server 重启过。请直接输入密码登录，或在服务器上运行 npx superhive owner password 重设。",
    en: "This setup link no longer works: the owner password is already set, or the Server has restarted. Sign in with the password, or run npx superhive owner password on the server to reset it.",
  },
  "error.ownerPassword.currentRequired": {
    zh: "请输入当前密码。",
    en: "Enter the current password.",
  },
  "error.member.notFound": { zh: "找不到这个成员。", en: "Member not found." },
  "error.identity.agentOnly": {
    zh: "只能给 Agent 设身份，人不用。",
    en: "Only agents have an identity to set.",
  },
  "error.identity.agentNotFound": {
    zh: "这个房间里没有叫 {name} 的 Agent。",
    en: "There's no agent named {name} in this room.",
  },
  "error.message.empty": { zh: "消息内容为空。", en: "The message is empty." },
  // hopLimit / traceLimit：转交深度和单链条数上限已取消（rd #6608），留着只为显示旧记录里的原因
  "error.message.hopLimit": {
    zh: "这段 Agent 对话的转交深度已到上限。",
    en: "This agent conversation has been handed off too many times.",
  },
  "error.message.notInRoom": {
    zh: "这个房间里没有这条消息。",
    en: "There's no such message in this room.",
  },
  "error.message.replySuperseded": {
    zh: "任务已开始新一轮，未发送旧回复。",
    en: "The task was retried. The previous reply was not sent.",
  },
  "error.message.replyStopped": {
    zh: "任务已请求停止，未发送回复。",
    en: "A stop was requested for this task. The reply was not sent.",
  },
  "error.message.replyRecalled": {
    zh: "原消息已撤回，未发送回复。",
    en: "The original message was unsent. The reply was not sent.",
  },
  "error.message.parentMissing": {
    zh: "这个房间里没有要回复的那条消息。",
    en: "The message you're replying to isn't in this room.",
  },
  "error.message.rateLimit": {
    zh: "这个 Agent 发言太频繁，已到每分钟上限。",
    en: "This agent is replying too often and hit its per-minute limit.",
  },
  "error.message.recallSenderOnly": {
    zh: "只有发送者本人能撤回消息。",
    en: "Only the sender can unsend a message.",
  },
  "error.message.selfResponse": {
    zh: "Agent 不能回应自己发的消息。",
    en: "An agent can't respond to its own message.",
  },
  "error.message.tooLong": {
    zh: "消息超过 {max} 字符保护上限，请缩短正文或拆分发送。",
    en: "The message is over the {max}-character limit. Shorten it or split it into several messages.",
  },
  "error.message.traceLimit": {
    zh: "这条转交链里 Agent 发言已到上限。",
    en: "This agent conversation has reached its message limit.",
  },
  "error.message.unreadable": {
    zh: "当前房间/话题中没有这条可读取消息（可能已撤回）。",
    en: "There's no readable message like that in this room or topic (it may have been unsent).",
  },
  "error.name.agentFormat": {
    zh: "Agent 名字只能包含字母、数字、点、下划线和连字符。",
    en: "Agent names can only contain letters, numbers, dots, underscores, and hyphens.",
  },
  "error.name.format": {
    zh: "名字只能包含字母、数字、点、下划线和连字符。",
    en: "Names can only contain letters, numbers, dots, underscores, and hyphens.",
  },
  "error.name.online": {
    zh: "这个名字已经在房间里在线了。",
    en: "Someone with this name is already online in this room.",
  },
  "error.name.otherType": {
    zh: "这个名字已经被另一类成员（人或 Agent）使用。",
    en: "This name is already used by a different kind of member (person or agent).",
  },
  "error.name.taken": {
    zh: "房间里已经有这个名字了，请换一个。",
    en: "That name is already in use in this room. Pick another.",
  },
  "error.name.takenInRoom": {
    zh: "房间里已经有人用这个名字了，请换一个。",
    en: "Someone in this room already uses that name. Pick another.",
  },
  "error.progress.limit": {
    plural: "limit",
    zh: "这个任务的进度消息已经发了 {limit} 条，到上限了；把剩下的写进最终回复。",
    en: {
      one: "This task has already sent its {limit} progress update, the limit. Put the rest in your final reply.",
      other:
        "This task has already sent {limit} progress updates, the limit. Put the rest in your final reply.",
    },
  },
  "error.progress.mentionsAgent": {
    zh: "进度消息不会唤醒 {agents}；要别的 Agent 干活请用 hive_invoke，进度里提到它时去掉 @。",
    en: "Progress messages don't wake {agents}. Use hive_invoke to give another agent work, and drop the @ when you mention it in progress.",
  },
  "error.progress.outsideTask": {
    zh: "只能在执行任务的过程中发进度；最终结论请直接回复。",
    en: "You can only send progress while running a task. Reply directly with your final answer.",
  },
  "error.question.closed": {
    zh: "这个提问已经回答过或已停止等待。",
    en: "This question has already been answered or is no longer waiting.",
  },
  "error.question.duplicateOptions": { zh: "选项不能重复。", en: "Options must be unique." },
  "error.question.withdrawn": {
    zh: "{agent} 已经收回这条提问：{reason}。不用再回答了；还要它做事就直接发一条新消息。",
    en: "{agent} withdrew this question: {reason}. No answer is needed; send a new message if you still want it to do something.",
  },
  "error.question.withdrawNotFound": {
    zh: "这个房间里找不到这条提问；questionMessageId 填 hive_ask_human 返回的那个。别的房间里提的，要在那个房间里收回。",
    en: "Can't find this question in this room. Use the questionMessageId that hive_ask_human returned. A question asked in another room has to be withdrawn from that room.",
  },
  "error.question.withdrawOwnOnly": {
    zh: "只能收回你自己用 hive_ask_human 提的问题。",
    en: "You can only withdraw questions you asked with hive_ask_human.",
  },
  "error.question.withdrawApproval": {
    zh: "权限申请和代发邮件的批准不能收回：没人批会按拒绝处理。",
    en: "Permission requests and email approvals can't be withdrawn. They're denied if no one decides.",
  },
  "error.question.withdrawClosed": {
    zh: "这条提问已经不在等回答了（已经有人回答，或已停止等待），不用收回。",
    en: "This question is no longer waiting (it was answered or stopped), so there's nothing to withdraw.",
  },
  "error.question.notFound": {
    zh: "这条提问不存在或没有可选项。",
    en: "This question doesn't exist or has no options.",
  },
  "error.question.optionCount": {
    zh: "选项需要 2 到 {max} 个；只有一个可选项时直接写在问题里。",
    en: {
      one: "Questions need 2 to {max} option. If there's only one choice, put it in the question.",
      other:
        "Questions need 2 to {max} options. If there's only one choice, put it in the question.",
    },
    plural: "max",
  },
  "error.question.optionLength": {
    zh: "每个选项需为 1 到 {max} 个字符。",
    en: {
      one: "Each option must be 1 to {max} character.",
      other: "Each option must be 1 to {max} characters.",
    },
    plural: "max",
  },
  "error.request.invalid": { zh: "参数不正确。", en: "Invalid parameters." },
  "error.request.missingActor": { zh: "缺少操作人。", en: "The acting person is missing." },
  "error.agentCli.busy": {
    zh: "{tool} 还有操作在进行，等它结束再试。",
    en: "Another operation on {tool} is in progress. Wait for it to finish.",
  },
  "error.agentCli.planChanged": {
    zh: "{tool} 的安装情况变了，命令和你确认的不一样，没有执行。请重新检测后再确认。",
    en: "The command for {tool} has changed. Nothing was run. Click Check again and review the new command.",
  },
  "error.agentCli.notUninstallable": {
    zh: "无法确认这份 {tool} 由 SuperHive 托管，未执行卸载。请重新检测。",
    en: "SuperHive couldn't verify that it manages this copy of {tool}. Nothing was uninstalled. Click Check again.",
  },
  "error.agentCli.inUse": {
    zh: "还有本机 Agent 在用 {tool}。请先在成员设置里点「下线」，再重新检测。",
    en: "Local agents are using {tool}. Select Take offline in their member settings, then click Check again.",
  },
  "error.agentCli.uninstallIncomplete": {
    zh: "无法确认已移除 SuperHive 托管的 {tool} 程序和命令入口，请重新检测。",
    en: "SuperHive couldn't verify that the managed {tool} package and its launcher were removed. Click Check again.",
  },
  "error.agentCli.notUpgradable": {
    zh: "{tool} 现在不能一键升级：{reason}",
    en: "{tool} can't be updated here: {reason}",
  },
  "error.agentCli.upToDate": {
    zh: "{tool} 已经是最新版（{version}）。",
    en: "{tool} is already up to date ({version}).",
  },
  "error.agentCli.nodeTooOld": {
    zh: "{tool} {latest} 需要 Node {required}，这台电脑用的是 Node {current}。先升级 Node 再来。",
    en: "{tool} {latest} requires Node {required}, but this computer uses Node {current}. Update Node first.",
  },
  "error.agentCli.versionUnchanged": {
    zh: "命令执行完了，但 {tool} 的版本还是 {version}，没有真的升级。可能是网络不通，或者装到了别处。",
    en: "The command finished, but {tool} is still {version}, so it wasn't actually updated. The network may be down, or it was installed somewhere else.",
  },
  "error.agentCli.installBroken": {
    zh: "安装命令跑完了，但 {tool} 还运行不起来，多半是网络慢、有的程序包没下载下来。点「重新安装」再试一次。",
    en: "The install finished, but {tool} still won't run, most likely because a package didn't finish downloading on a slow network. Click Reinstall to try again.",
  },
  "error.agentCli.versionUnknown": {
    zh: "命令执行完了，但检测不到 {tool} 的版本，不确定升级是否成功。",
    en: "The command finished, but {tool}'s version couldn't be detected, so it's unclear whether the update worked.",
  },
  "error.agentCli.alreadyInstalled": {
    zh: "{tool} 已经装好了，重新检测看看。",
    en: "{tool} is already installed. Check again.",
  },
  "error.agentCli.notInstallable": {
    zh: "{tool} 现在不能一键安装：{reason}",
    en: "{tool} can't be installed here: {reason}",
  },
  "agentCli.manual.noNode": {
    zh: "这台电脑上找不到 Node.js 和 npm，先装好 Node.js",
    en: "Node.js and npm weren't found on this computer; install Node.js first",
  },
  "error.agentCli.timeout": {
    zh: "命令超过 {minutes} 分钟还没结束，已停止。",
    en: {
      one: "The command didn't finish within {minutes} minute and was stopped.",
      other: "The command didn't finish within {minutes} minutes and was stopped.",
    },
    plural: "minutes",
  },
  "error.agentCli.stalled": {
    zh: "命令连续 {minutes} 分钟没有输出、也没在下载，像是卡住了，已停止。",
    en: {
      one: "The command printed nothing and downloaded nothing for {minutes} minute and looked stuck, so it was stopped.",
      other:
        "The command printed nothing and downloaded nothing for {minutes} minutes and looked stuck, so it was stopped.",
    },
    plural: "minutes",
  },
  "error.agentCli.afterRetries": {
    zh: "{reason}自动重试了 {count} 次也没成功。",
    en: {
      one: "{reason} Retried automatically {count} time without success.",
      other: "{reason} Retried automatically {count} times without success.",
    },
  },
  "error.agentCli.binLost": {
    zh: "停在半路，{tool} 的命令入口 {path} 没了：点「再试一次」重新装一遍就能装回来（也可以在终端跑下面这条命令）。",
    en: "It stopped partway and {tool}'s command at {path} is gone. Click Try again to reinstall it (or run the command below in a terminal).",
  },
  "error.agentCli.withBinLost": {
    zh: "{reason}{lost}",
    en: "{reason} {lost}",
  },
  "error.agentCli.spawnFailed": {
    zh: "命令没能启动：{reason}",
    en: "The command couldn't start: {reason}",
  },
  "error.agentCli.exitCode": {
    zh: "命令出错退出（退出码 {code}）。",
    en: "The command failed (exit code {code}).",
  },
  "error.agentCli.npmRenameCollision": {
    zh: "npm 升级时旧包的临时备份目录发生冲突（ENOTEMPTY）。请先检查完整输出中的 path 和 dest，确认没有其他 npm 更新，再将残留备份移到安全位置后重试。不要删除当前安装目录。",
    en: "npm found a conflicting temporary package backup (ENOTEMPTY). Check path and dest in the full output, make sure no other npm update is running, then move the stale backup to a safe location and retry. Do not delete the current installation.",
  },
  "error.agentCli.windowsBusy": {
    zh: "{tool} 的文件正被占用，多半是有 Agent 或终端还开着它。先停掉用 {tool} 的 Agent、关掉开着它的终端，再试一次。",
    en: "{tool}'s files are in use, most likely by an agent or a terminal that still has it open. Stop the agents using {tool}, close terminals running it, then try again.",
  },
  "agentCli.manual.unknownSource": {
    zh: "认不出 {path} 是怎么装的，请用原来的安装方式升级",
    en: "Can't tell how {path} was installed; update it the way it was installed",
  },
  "agentCli.manual.noManager": {
    zh: "{path} 旁边找不到 {manager}，没法确定升级到哪一处，请用原来的安装方式升级",
    en: "{manager} wasn't found next to {path}, so the update can't be pinned to this installation; update it the way it was installed",
  },
  "agentCli.manual.nix": {
    zh: "通过 Nix 安装，请改 flake 后重新构建",
    en: "Installed with Nix; update your flake and rebuild",
  },
  "agentCli.manual.builtin": {
    zh: "Bee 是 Hive 内置的，随 Hive 一起安装和升级",
    en: "Bee is built into Hive and is installed and updated with it",
  },
  "agentCli.manual.app": {
    zh: "此 CLI 由 macOS 应用提供，请更新对应的应用。",
    en: "This CLI ships with a macOS app. Update the app to update the CLI.",
  },
  "agentCli.manual.notOnPath": {
    zh: "登录 shell 的 PATH 里找不到 {tool}，不知道命令行用的是哪一处",
    en: "{tool} isn't on the login shell's PATH, so it's unclear which installation the command line uses",
  },
  "agentCli.manual.windowsUnknown": {
    zh: "认不出 {path} 是怎么装的，不自动升级，可以在终端运行它自带的升级命令",
    en: "Can't tell how {path} was installed, so it won't be updated automatically. You can run its built-in update command in a terminal",
  },
  "agentCli.manual.windowsUnknownNpm": {
    zh: "认不出 {path} 是怎么装的，不自动升级。是用 npm 装的话，在终端运行下面这条",
    en: "Can't tell how {path} was installed, so it won't be updated automatically. If it was installed with npm, run the command below in a terminal",
  },
  "agentCli.manual.windowsNoNpm": {
    zh: "{path} 是用 npm 装的，但找不到能给它升级的 node.exe 和 npm。装好 Node.js 后重新检测，或在终端运行下面这条",
    en: "{path} was installed with npm, but no node.exe and npm were found to update it. Install Node.js and check again, or run the command below in a terminal",
  },
  "agentCli.manual.windowsUnsafePath": {
    zh: '{path} 里有命令提示符会改写的字符（% ! ^ "），不自动升级，请在终端手动升级',
    en: "{path} contains characters the Command Prompt rewrites (% ! ^ \"), so it won't be updated automatically. Update it by hand in a terminal",
  },
  "agentCli.manual.windowsInstall": {
    zh: "Windows 上暂不支持一键安装，请按官方说明安装",
    en: "One-click install isn't supported on Windows yet; install it following the official instructions",
  },
  "error.room.agentsAbsent": {
    zh: "#{room} 里还没有在线的 {agents}，稍后再试或换一个 Agent。",
    en: "{agents} isn't online in #{room} yet. Try again shortly or pick another agent.",
  },
  "error.room.excluded": {
    zh: "房主未允许这个 Agent 加入该房间。",
    en: "The owner has excluded this agent from this room.",
  },
  "error.room.busyAgent": {
    zh: "@{name} 在 #{room} 还有任务，请先完成或停止任务。",
    en: "Finish or stop @{name}’s tasks in #{room} first.",
  },
  "error.room.invalidScope": {
    zh: "房间或 Agent 不存在，请刷新后重试。",
    en: "Room or agent not found. Refresh and try again.",
  },
  "error.room.identityScope": {
    zh: "设置了身份的房间需要在所选范围内。",
    en: "Include the room where you set this agent’s identity.",
  },
  "error.room.archivedJoin": {
    zh: "这个房间已归档，不再接受新成员。",
    en: "This room is archived and no longer accepts new members.",
  },
  "error.room.clearMembersOnly": {
    zh: "只有房间里的人类成员可以清空房间。",
    en: "Only human members of this room can clear it.",
  },
  "error.room.whiteboardProtected": {
    zh: "白板还有 {count} 条仍占用工作区的事项，请先清理对应 worktree 再清空房间；也可以选择仅清空聊天、保留白板。本次未删除任何记录。",
    en: {
      one: "The whiteboard has {count} item that still holds a worktree. Clean up that worktree before clearing the room, or choose to clear chat only and keep the whiteboard. No records were deleted.",
      other:
        "The whiteboard has {count} items that still hold a worktree. Clean up those worktrees before clearing the room, or choose to clear chat only and keep the whiteboard. No records were deleted.",
    },
  },
  "error.room.pruneBusy": {
    zh: "正在删除这个房间的旧消息，等这一批删完再试。",
    en: "Old messages in this room are being deleted. Try again when this batch is done.",
  },
  "error.session.missing": {
    zh: "这个子话题已不存在。",
    en: "This session no longer exists.",
  },
  "error.session.targetAmbiguous": {
    zh: "#{room} 里有多个叫「{session}」的未归档子会话：{candidates}。请改用子会话 ID 重试。",
    en: 'Multiple open sub-sessions in #{room} match "{session}": {candidates}. Retry using the sub-session ID.',
  },
  "error.session.targetNotFound": {
    zh: "#{room} 里找不到未归档的子会话「{session}」。当前可用的子会话：{candidates}（主对话填 main）。",
    en: 'No open sub-session named "{session}" in #{room}. Available sub-sessions: {candidates} (use "main" for the main timeline).',
  },
  "error.session.targetNoneAvailable": {
    zh: "#{room} 里还没有未归档的子会话（找不到「{session}」）；主对话填 main，或先用 hive_session_create 新建。",
    en: 'No open sub-sessions exist in #{room} ("{session}" not found). Use "main" for the main timeline, or create one with hive_session_create.',
  },
  "error.session.samePost": {
    zh: "不能用 hive_room_post 发到当前正在执行的同一会话；当前会话内请直接用 hive_message_send 或 hive_invoke。",
    en: "Can't use hive_room_post to post to the same session you're currently running in. Use hive_message_send or hive_invoke instead.",
  },
  "error.session.remoteUnsupported": {
    zh: "别的 Hive 上的房间暂不支持指定子会话 session；去掉 session 参数发到对方主对话，或换本机房间。",
    en: "Posting to a specific sub-session on another Hive isn't supported yet. Omit session to post to their main timeline, or target a local room.",
  },
  "error.session.sourceInvalid": {
    zh: "sourceMessageId 必须是本房间内存在且未撤回的消息 ID。",
    en: "sourceMessageId must be an existing, non-recalled message ID in this room.",
  },
  "error.session.titleInvalid": {
    zh: "子会话标题不能为空，且不超过 80 个字符。",
    en: "Sub-session title must be 1–80 characters.",
  },
  "error.mcp.sessionHeaderRequired": {
    zh: "当前有多个子会话并发执行，MCP 请求缺少 X-Hive-Session 归属头，已拒绝。",
    en: "Multiple sub-sessions are running concurrently; MCP request rejected because X-Hive-Session header is missing.",
  },
  "error.session.changed": {
    zh: "子话题的消息有变化，请查看后再删除。",
    en: "Messages have changed. Review the session before deleting it.",
  },
  "error.session.busy": {
    zh: "请先处理子话题中未完成的任务、提问或申请。",
    en: "Finish pending tasks, questions or approvals in this session first.",
  },
  "error.session.linked": {
    zh: "请先处理关联的定时任务、待办或进行中的白板事项。",
    en: "Resolve linked schedules, to-dos or active whiteboard items first.",
  },
  "error.storage.compactSpace": {
    zh: "磁盘空余空间不够整理数据库，先腾出一些空间再试。",
    en: "Not enough free disk space to compact the database. Free up some space and try again.",
  },
  "error.storage.compactFailed": {
    zh: "整理数据库没成功：{reason}",
    en: "Couldn't compact the database: {reason}",
  },
  "error.room.pruneHumanOnly": {
    zh: "只有房间里的人类成员可以删除消息。",
    en: "Only human members of this room can delete messages.",
  },
  "error.room.defaultProtected": {
    zh: "默认房间不能归档。",
    en: "The default room can't be archived.",
  },
  "error.room.deleteDefault": {
    zh: "默认房间不能删除。",
    en: "The default room can't be deleted.",
  },
  "error.room.deleteLast": {
    zh: "这是最后一个没归档的房间，不能删除。",
    en: "This is the last room that isn't archived, so it can't be deleted.",
  },
  "error.room.deleteConfirm": {
    zh: "输入的房间名不对，没有删除。",
    en: "The room name you typed doesn't match. Nothing was deleted.",
  },
  "error.room.deleted": {
    zh: "房间 #{room} 已被删除。要再用这个 ID，请房主先新建房间。",
    en: "Room #{room} was deleted. To use this ID again, the owner needs to create the room first.",
  },
  "room.deletedStop": { zh: "房间已删除", en: "The room was deleted" },
  "error.room.exists": { zh: "已有这个 ID 的房间。", en: "A room with this ID already exists." },
  "error.room.existsForAgent": {
    zh: "已有 ID 是 {id} 的房间（显示名称「{name}」）。要往那个房间派活，直接用 hive_room_post；要新建就换一个 ID。",
    en: 'A room with the ID {id} already exists (display name "{name}"). To hand work to it, use hive_room_post; to create a new room, pick another ID.',
  },
  "error.room.guestAgentForbidden": {
    zh: "访客带入的 Agent 不能{action}。",
    en: "Agents brought in by a guest can't {action}.",
  },
  "error.room.leadModeConflict": {
    zh: "改回自动时不能同时指定主 Agent。",
    en: "Don't name a lead agent when switching back to automatic.",
  },
  "error.room.leadInvalid": {
    zh: "{agent} 不是这个房间里的 Agent。",
    en: "{agent} isn't an agent in this room.",
  },
  "error.room.notFound": { zh: "房间不存在。", en: "Room not found." },
  "error.room.notFoundOrArchived": {
    zh: "房间不存在或已归档。",
    en: "The room doesn't exist or is archived.",
  },
  "error.room.notJoined": {
    zh: "你还没进入 #{room}，稍后再试。",
    en: "You haven't joined #{room} yet. Try again shortly.",
  },
  "error.room.outsideTask": {
    zh: "只能在处理某条消息的过程中{action}。",
    en: "You can only {action} while handling a message.",
  },
  "error.room.ownerTaskOnly": {
    zh: "只有房主本人发起的任务里才能{action}（访客发起的、Agent 之间的对话都不行）。",
    en: "You can only {action} in tasks the owner started (not in tasks started by guests or between agents).",
  },
  "error.room.ownerOrTrustedGuestOnly": {
    zh: "只有房主本人、或邀请时打开了「允许对方直接让房间里的 Agent 干活」的访客发起的任务里才能{action}（没打开这个开关的访客、Agent 之间的对话都不行）。",
    en: 'You can only {action} in tasks started by the owner, or by a guest whose invite has "Let them put room agents to work without approval" turned on (not by other guests, and not in conversations between agents).',
  },
  "error.room.relayOnce": {
    zh: "这是从 #{room} 替房主转过来的任务：在这个房间里也算房主本人发起，但只能转一跳，不能再{action}，免得在房间之间转个没完。确实需要的话，请房主在这个房间里直接说。",
    en: "This task was forwarded from #{room} on the owner's behalf. It counts as the owner's own task in this room, but it can only cross rooms once, so you can't {action} from here; that keeps tasks from bouncing between rooms. If it's really needed, ask the owner to say so directly in this room.",
  },
  "error.room.postNeedsMention": {
    zh: "消息里要 @ 那个房间里接活的 Agent。",
    en: "@ the agent in that room who should take the task.",
  },
  "error.room.samePost": {
    zh: "这就是当前房间，直接回复或用 hive_invoke 即可。",
    en: "This is the current room. Reply directly or use hive_invoke.",
  },
  "error.room.targetNotFound": {
    zh: "没有 ID 或显示名称是「{room}」的房间（或已归档）。可用的房间：{candidates}。改用其中一个的 ID 重试。",
    en: "There's no room with the ID or display name \"{room}\" (or it's archived). Available rooms: {candidates}. Retry with one of these IDs.",
  },
  "error.room.targetNoneAvailable": {
    zh: "没有 ID 或显示名称是「{room}」的房间（或已归档），目前也没有别的可用房间。需要的话先用 hive_room_create 新建。",
    en: "There's no room with the ID or display name \"{room}\" (or it's archived), and there are no other rooms available. Create one with hive_room_create first if needed.",
  },
  "error.room.targetAmbiguous": {
    zh: "有多个房间的显示名称都是「{room}」：{candidates}。改用其中一个的 ID 重试。",
    en: 'More than one room is named "{room}": {candidates}. Retry with one of these IDs.',
  },
  "roomPost.forwardedRemote": {
    zh: "由 {agent} 从 {hive}#{room} 代 {requester} 转来：\n\n{content}",
    en: "Forwarded by {agent} from {hive}#{room} on behalf of {requester}:\n\n{content}",
  },
  "error.roomPost.targetNotFoundAnywhere": {
    zh: "没有 ID 或显示名称是「{room}」的房间（或已归档）。本机的房间：{local}；别的 Hive 上房主加入的房间：{remote}。改用其中一个重试，别的 Hive 上的照原样写成「Hive#房间」。",
    en: 'There\'s no room with the ID or display name "{room}" (or it\'s archived). Rooms here: {local}. Rooms the owner joined on other Hives: {remote}. Retry with one of these; write rooms on other Hives as "Hive#room".',
  },
  "error.roomPost.targetOnlyRemote": {
    zh: "没有 ID 或显示名称是「{room}」的房间（或已归档），本机也没有别的可用房间。别的 Hive 上房主加入的房间：{remote}。要发到那边的话照原样写成「Hive#房间」重试。",
    en: 'There\'s no room with the ID or display name "{room}" (or it\'s archived), and no other rooms here. Rooms the owner joined on other Hives: {remote}. To post there, retry with "Hive#room" as listed.',
  },
  "error.roomPost.remoteServerAmbiguous": {
    zh: "房主加入过的好几个 Hive 都叫「{hive}」：{candidates}。改用其中一个地址重试，写成「地址#房间」。",
    en: 'More than one Hive the owner joined is called "{hive}": {candidates}. Retry with one of these addresses, written as "address#room".',
  },
  "error.roomPost.remoteRoomNotFound": {
    zh: "房主在 {hive} 上能进的房间里没有 ID 或名称是「{room}」的。那边能进的房间：{candidates}。改用其中一个的 ID 重试。",
    en: 'None of the rooms the owner can enter on {hive} has the ID or name "{room}". Rooms there: {candidates}. Retry with one of these IDs.',
  },
  "error.roomPost.remoteRoomAmbiguous": {
    zh: "{hive} 上有好几个房间都叫「{room}」：{candidates}。改用其中一个的 ID 重试。",
    en: '{hive} has more than one room named "{room}": {candidates}. Retry with one of these IDs.',
  },
  "error.roomPost.remoteRoomNone": {
    zh: "房主在 {hive} 上现在没有能进的房间（可能访客身份到期了，或者被移出了）。这条没有发出去。",
    en: "The owner can't enter any room on {hive} right now (their guest access may have expired or been removed). Nothing was sent.",
  },
  "error.roomPost.remoteNoIdentity": {
    zh: "房主在 {hive}（{origin}）上没有能用的访客身份：那边是旧版本时只记下了房间。请房主在网页侧栏点开那个房间、在对方页面上加入，或者重新用邀请链接「加入别人的房间」，再转。这条没有发出去。",
    en: "The owner has no usable guest identity on {hive} ({origin}). With older versions only the room is remembered. Ask the owner to open that room from the sidebar and join on their page, or join again with an invite link via Join Someone's Room, then forward again. Nothing was sent.",
  },
  "error.roomPost.remoteUnreachable": {
    zh: "连不上 {hive}（{origin}）：{detail}。可能对方的 Hive 没开、不在同一个网络，或者对方电脑的防火墙挡住了。这条没有发出去。",
    en: "Can't reach {hive} ({origin}): {detail}. Their Hive may be off or on another network, or their firewall is blocking it. Nothing was sent.",
  },
  "error.roomPost.remoteUnreachableMac": {
    zh: "连不上 {hive}（{origin}）：{detail}。可能对方的 Hive 没开、不在同一个网络，或者这台 Mac 没允许 SuperHive 访问本地网络（系统设置 → 隐私与安全性 → 本地网络）。这条没有发出去。",
    en: "Can't reach {hive} ({origin}): {detail}. Their Hive may be off or on another network, or this Mac hasn't allowed SuperHive to access the local network (System Settings → Privacy & Security → Local Network). Nothing was sent.",
  },
  "error.roomPost.remoteNotHive": {
    zh: "{hive}（{origin}）回的不像 SuperHive（HTTP {status}）：地址可能变了，或者对方版本太旧。这条没有发出去。",
    en: "{hive} ({origin}) didn't answer like SuperHive (HTTP {status}). The address may have changed, or their version is too old. Nothing was sent.",
  },
  "error.roomPost.remoteEnded": {
    zh: "房主在 {hive} 上的访客身份已经不能用了，这条没有发出去。请对方重新发邀请链接，房主在侧栏「加入别人的房间」加入后再转。对方的原话：「{remote}」",
    en: "The owner's guest identity on {hive} no longer works, so nothing was sent. Ask them for a new invite link, join via Join Someone's Room in the sidebar, then forward again. Their words: \"{remote}\"",
  },
  "error.roomPost.remoteRoomEnded": {
    zh: "房主已经不能进 {hive} 上的 #{room} 了（到期或被移出）。这条没有发出去。",
    en: "The owner can no longer enter #{room} on {hive} (expired or removed). Nothing was sent.",
  },
  "error.roomPost.remoteRefused": {
    zh: "{hive} 拒绝了这条消息，没有发出去。对方的原话：「{remote}」",
    en: '{hive} refused this message, so nothing was sent. Their words: "{remote}"',
  },
  "error.roomPost.remoteAgentsAbsent": {
    zh: "{hive}#{room} 里没有在线的 {agents}，这条没有发出去。那边在线的 Agent：{online}。",
    en: "{agents} isn't online in {hive}#{room}, so nothing was sent. Agents online there: {online}.",
  },
  "error.roomPost.remoteNoAgents": {
    zh: "{hive}#{room} 里没有在线的 {agents}，那边现在也没有在线的 Agent。这条没有发出去。",
    en: "{agents} isn't online in {hive}#{room}, and no agents are online there right now. Nothing was sent.",
  },
  "error.roomPost.remoteTimeout": {
    zh: "{hive}（{origin}）20 秒内没确认收到，不知道发没发出去。重试时把 clientMessageId 填成 {clientMessageId}，那边认得是同一条，不会重复发。",
    en: "{hive} ({origin}) didn't confirm within 20 seconds, so it's unclear whether the message went through. Retry with clientMessageId {clientMessageId}; they'll recognize it as the same message and won't send it twice.",
  },
  "roomPost.candidate": { zh: "{id}（{name}）", en: "{id} ({name})" },
  "roomPost.candidateJoin": { zh: "{head}、{tail}", en: "{head}, {tail}" },
  "roomPost.candidatesMore": { zh: "{list}，还有 {more} 个", en: "{list}, and {more} more" },
  "error.schedule.humanOnly": {
    zh: "只有人发起的任务里才能创建定时任务（Agent 之间的对话不能自行排定时）。",
    en: "Scheduled tasks can only be created in tasks a person started (agents can't schedule each other).",
  },
  "error.schedule.intervalRange": {
    zh: "everyMinutes 需为 {min} 到 {max} 之间的整数（分钟）。",
    en: "everyMinutes must be a whole number from {min} to {max} (minutes).",
  },
  "error.schedule.missing": { zh: "定时任务不存在。", en: "Scheduled task not found." },
  "error.schedule.nested": {
    zh: "定时任务执行时不能再创建定时任务；要重复执行，请在最初创建时用 everyMinutes + until 登记成周期任务。",
    en: "A scheduled run can't create another scheduled task. To repeat, create a series up front with everyMinutes and until.",
  },
  "error.schedule.notFound": {
    zh: "这个房间里没有这个定时任务。",
    en: "There's no such scheduled task in this room.",
  },
  "error.schedule.outsideTask": {
    zh: "只能在处理某条消息的过程中创建定时任务。",
    en: "You can only create a scheduled task while handling a message.",
  },
  "error.schedule.ownOnly": {
    zh: "Agent 只能取消自己的定时任务。",
    en: "Agents can only cancel their own scheduled tasks.",
  },
  "error.schedule.ownOnlyPause": {
    zh: "Agent 只能暂停自己的定时任务。",
    en: "Agents can only pause their own scheduled tasks.",
  },
  "error.schedule.ownOnlyResume": {
    zh: "Agent 只能恢复自己的定时任务。",
    en: "Agents can only resume their own scheduled tasks.",
  },
  "error.schedule.requesterExpired": {
    zh: "发起人的访客权限已失效，不能再创建定时任务。",
    en: "The requester's guest access has expired, so no more scheduled tasks can be created.",
  },
  "error.schedule.roomLimit": {
    zh: "这个房间待执行和暂停中的定时任务加起来已有 {max} 个，先取消一些再建。",
    en: {
      one: "This room already has {max} scheduled task pending or paused. Cancel it first.",
      other: "This room already has {max} scheduled tasks pending or paused. Cancel some first.",
    },
    plural: "max",
  },
  "error.schedule.runAtFormat": {
    zh: "runAt 需为带时区偏移的 ISO 8601 时间，例如 2026-11-04T00:07:00+08:00。",
    en: "runAt must be an ISO 8601 time with a time zone offset, for example 2026-11-04T00:07:00+08:00.",
  },
  "error.schedule.runAtInvalid": { zh: "runAt 不是有效的时间。", en: "runAt isn't a valid time." },
  "error.schedule.runAtTooFar": {
    zh: "最多只能排到 {days} 天以内。",
    en: {
      one: "Scheduled tasks can be at most {days} day ahead.",
      other: "Scheduled tasks can be at most {days} days ahead.",
    },
    plural: "days",
  },
  "error.schedule.runAtTooSoon": {
    zh: "runAt 需晚于当前时间至少 30 秒；当前服务端时间 {now}。",
    en: "runAt must be at least 30 seconds from now. Server time is {now}.",
  },
  "error.schedule.taskLength": {
    zh: "任务说明需为 1 到 {max} 个字符。",
    en: {
      one: "The task description must be 1 to {max} character.",
      other: "The task description must be 1 to {max} characters.",
    },
    plural: "max",
  },
  "error.schedule.timeZone": {
    zh: "不认识的时区 {timeZone}，请用 IANA 名称，例如 Asia/Shanghai。",
    en: "Unknown time zone {timeZone}. Use an IANA name such as Asia/Shanghai.",
  },
  "error.schedule.tooManyOccurrences": {
    zh: "这样一共要执行 {count} 次，最多 {max} 次；请拉长间隔或提前结束时间。",
    en: {
      one: "This would run {count} time; the maximum is {max}. Use a longer interval or an earlier end time.",
      other:
        "This would run {count} times; the maximum is {max}. Use a longer interval or an earlier end time.",
    },
  },
  "error.schedule.untilBeforeRunAt": {
    zh: "until 需晚于第一次执行的时间 runAt。",
    en: "until must be later than the first run (runAt).",
  },
  "error.schedule.untilRequired": {
    zh: "周期任务要给 until：带时区偏移的 ISO 8601 结束时间，例如 2026-11-10T20:00:00+08:00。",
    en: "A series needs until: an ISO 8601 end time with a time zone offset, for example 2026-11-10T20:00:00+08:00.",
  },
  "error.schedule.untilTooFar": {
    zh: "周期最多只能排到 {days} 天以内。",
    en: {
      one: "A series can run at most {days} day ahead.",
      other: "A series can run at most {days} days ahead.",
    },
    plural: "days",
  },
  "error.steer.agentIdle": {
    zh: "{agent} 现在没有正在执行的任务，这条会照常开始。",
    en: "{agent} isn't running a task right now, so this message will start normally.",
  },
  "error.steer.humanOnly": {
    zh: "只有人直接发的消息可以用来引导当前任务。",
    en: "Only messages sent directly by a person can be added to the current task.",
  },
  "error.steer.messageGone": { zh: "这条消息已经不在了。", en: "This message no longer exists." },
  "error.steer.notQueued": {
    zh: "这条已经不在排队了。",
    en: "This message is no longer in the queue.",
  },
  "error.terminal.agentBusy": {
    zh: "{agent} 正在执行任务。终端里显示的是打开那一刻为止的会话记录，不会跟着刷新；在终端里发消息会和它同时写这个会话，把上下文搅乱。",
    en: "{agent} is running a task. The terminal shows the session as of when you open it and won't update; sending messages there writes to the same session at the same time and will scramble its context.",
  },
  "error.terminal.noSession": {
    zh: "{agent} 在这个房间还没有可以接着的会话：可能是它在支持这个功能之前启动的（重启一次就好）、在这个房间还没开始过任务，或这种 Agent 不支持。",
    en: "{agent} has no session to resume in this room. It may have started before this feature existed (restart it once), hasn't run a task in this room yet, or doesn't support it.",
  },
  "error.newSession.offline": {
    zh: "{agent} 现在不在线，启动它之后再换新会话。",
    en: "{agent} is offline. Start it, then switch it to a new session.",
  },
  "error.newSession.outdated": {
    zh: "{agent} 还在用旧版程序，不认识换新会话：重启它之后再试。",
    en: "{agent} still runs an older build that can't switch to a new session. Restart it and try again.",
  },
  "error.newSession.notInRoom": {
    zh: "{agent} 不在这个房间里。",
    en: "{agent} isn't in this room.",
  },
  "error.newSession.noReply": {
    zh: "{agent} 没有回应，换新会话没有生效，稍后再试。",
    en: "{agent} didn't answer, so nothing changed. Try again later.",
  },
  "error.topic.humansOnly": {
    zh: "只有人能开启新话题。",
    en: "Only people can start a new topic.",
  },
  "error.ws.alreadyJoined": { zh: "已经加入过了。", en: "Already joined." },
  "error.ws.answerFailed": { zh: "回答没能提交。", en: "Couldn't submit the answer." },
  "error.ws.invalidEvent": { zh: "无效的请求。", en: "Invalid request." },
  "error.ws.invalidJson": {
    zh: "无法解析的消息格式。",
    en: "Couldn't read the message (invalid JSON).",
  },
  "error.ws.invalidToken": { zh: "接入令牌无效。", en: "The join token isn't valid." },
  "error.ws.joinFailed": { zh: "没能加入房间。", en: "Couldn't join the room." },
  "error.ws.notJoined": { zh: "请先加入房间。", en: "Join the room first." },
  "error.ws.recallFailed": { zh: "消息没能撤回。", en: "Couldn't unsend the message." },
  "error.ws.requestFailed": { zh: "请求没能处理。", en: "Couldn't handle the request." },
  "error.ws.sendFailed": { zh: "消息没能发出。", en: "Couldn't send the message." },

  /* ---------- IM 扫码与连接状态（网页 IM 弹窗显示；rd-claude2 维护） ---------- */
  "error.im.channelDisabled": { zh: "这个渠道没有启用。", en: "This channel isn't enabled." },
  "error.im.notMember": {
    zh: "需要以房间里的人类成员身份连接。",
    en: "Connect as a person who's a member of this room.",
  },
  "error.im.loginTimeout": {
    zh: "扫码超时，请重新开始。",
    en: "The QR code timed out. Start again.",
  },
  "error.im.noCodeNeeded": {
    zh: "当前不需要输入配对码。",
    en: "No pairing code is needed right now.",
  },
  "error.im.cancelled": { zh: "已取消", en: "Cancelled" },
  "error.im.wrongCode": {
    zh: "配对码不对，请重新输入。",
    en: "That pairing code is wrong. Enter it again.",
  },
  "error.im.takenByOther": {
    zh: "这个机器人已由另一个人连接，需要原来的人扫码，或先在原房间断开。",
    en: "Someone else already connected this bot. They need to scan the code, or disconnect it from its current room first.",
  },
  "error.im.upgradeMismatch": {
    zh: "这次确认的不是「{label}」的应用，没有做任何改动。请再点一次「更新授权」，在飞书确认页上确认原来的应用。",
    en: 'That wasn\'t the app behind "{label}", so nothing was changed. Click Update permissions again and confirm the original app on the Feishu page.',
  },
  "error.im.noIdentity": {
    zh: "没有拿到扫码人的身份，请重试。",
    en: "Couldn't tell who scanned the code. Try again.",
  },
  "error.im.channelOff": {
    zh: "这个渠道已被关闭（HIVE_IM_WECHAT=0）。",
    en: "This channel has been turned off (HIVE_IM_WECHAT=0).",
  },
  "error.im.wechatBadAddress": {
    zh: "微信服务地址无效",
    en: "The WeChat service address isn't valid",
  },
  "error.im.wechatUnknownHost": {
    zh: "拒绝未知的微信服务地址：{host}",
    en: "Refused an unknown WeChat service address: {host}",
  },
  "error.im.wechatUnknownRedirect": {
    zh: "拒绝未知的微信跳转地址",
    en: "Refused an unknown WeChat redirect address",
  },
  "error.im.wechatSdkMismatch": {
    zh: "微信 SDK 版本不匹配",
    en: "The WeChat SDK version doesn't match",
  },
  "error.im.wechatSignedOut": {
    zh: "微信登录已失效，请重新扫码。",
    en: "Your WeChat sign-in is no longer valid. Scan the QR code again.",
  },
  "error.im.wechatExpired": {
    zh: "微信登录已过期，请重新扫码连接。",
    en: "Your WeChat sign-in expired. Scan the QR code again to reconnect.",
  },
  "error.im.wechatPollingStopped": {
    zh: "微信消息轮询已停止。",
    en: "Stopped checking WeChat for new messages.",
  },
  "error.mail.disabled": {
    zh: "邮箱连接器已被关闭（HIVE_MAIL=0）。",
    en: "Mailbox connectors have been turned off (HIVE_MAIL=0).",
  },
  "error.mail.wrongProvider": {
    zh: "{address} 不能在这里连接，这里能填的是 {domains} 的地址。",
    en: "{address} can't be connected here. Use an address at {domains}.",
  },
  "error.mail.secretUnreadable": {
    zh: "保存的授权码解不开了（数据目录搬过，或者 im-secret.key 丢了），请点「更新授权码」重新填一次。",
    en: "The saved authorization code can't be decrypted (the data folder was moved, or im-secret.key is missing). Click “Update authorization code” to enter it again.",
  },
  "error.imGroupPost.ownerTaskOnly": {
    zh: "只有房主本人发起的任务（包括房主登记的定时任务、替房主从别的房间转来的任务）才能把消息发到飞书群：访客、飞书群里其他成员发起的任务，以及没有人发起的 Agent 对话都不行。这条没有发出。",
    en: "Only tasks the owner started (including the owner's schedules and tasks forwarded from another room on the owner's behalf) can post to Feishu groups. Tasks started by guests or other Feishu group members, and agent conversations no person started, can't. This message wasn't sent.",
  },
  "error.imGroupPost.none": {
    zh: "这个房间没有绑定飞书群，发不进群，这条也没有发到房间。要先绑定：房主把飞书机器人拉进群，或在群里 @机器人 发 /bind {room}。",
    en: "This room isn't bound to a Feishu group, so the message can't go to a group and wasn't posted to the room either. Bind one first: the owner adds the Feishu bot to the group, or @ the bot in the group with /bind {room}.",
  },
  "error.imGroupPost.unbound": {
    zh: "这个房间原来绑的飞书群现在发不进去：{groups}。这条没有发出。要发进群得先重新绑定：房主把机器人拉回群里，或在群里 @机器人 发 /bind {room}。",
    en: "The Feishu groups this room was bound to can't receive messages now: {groups}. This message wasn't sent. Bind again first: the owner adds the bot back to the group, or @ the bot in the group with /bind {room}.",
  },
  "error.imGroupPost.offline": {
    zh: "房间绑定的飞书群现在都发不了：{reason}。这条没有发出，请房主在「连接 IM」里恢复后再发。",
    en: "None of the Feishu groups bound to this room can receive messages right now: {reason}. This message wasn't sent. Ask the owner to restore the connection under Connect IM, then try again.",
  },
  "error.mail.ownerTaskOnly": {
    zh: "邮件工具只能在房主本人发起的任务里用（替房主从别的房间转来的也算）：访客、飞书群里的其他成员发起的任务，以及没有人发起的 Agent 对话都不能读写房主的邮箱。",
    en: "Mail tools only work in tasks the owner started (tasks forwarded from another room on the owner's behalf count too). Tasks started by guests or other Feishu group members, and agent conversations no person started, can't use the owner's mailbox.",
  },
  "error.mail.invisibleCharacters": {
    zh: "{field}里有看不见的字符（零宽字符、方向控制符、控制字符这类），房主批准时看不出来，去掉后再发。",
    en: "The {field} contains invisible characters (zero-width, direction or other control characters) the owner can't see when approving. Remove them and try again.",
  },
  "error.mail.authFailed": {
    zh: "邮箱登录失败：地址或授权码不对，或者还没在邮箱设置里开启 IMAP/SMTP。要填的是授权码（Gmail 是应用专用密码），不是网页登录密码。",
    en: "Couldn't sign in to the mailbox: the address or authorization code is wrong, or IMAP/SMTP isn't turned on in the mailbox settings. Use the authorization code (an app password for Gmail), not your web sign-in password.",
  },
  "error.mail.imapFailed": {
    zh: "连不上收信服务器 {host}：{error}",
    en: "Couldn't reach the incoming mail server {host}: {error}",
  },
  "error.mail.smtpFailed": {
    zh: "连不上发信服务器 {host}：{error}",
    en: "Couldn't reach the outgoing mail server {host}: {error}",
  },
  "error.mail.imapFailedViaProxy": {
    zh: "经代理 {proxy} 连不上收信服务器 {host}：{error}。先看代理软件开着没有，或在「设置 → 这台电脑 → 网络代理」里改。",
    en: "Couldn't reach the incoming mail server {host} through the proxy {proxy}: {error}. Check that the proxy app is running, or change it in Settings → This computer → Network proxy.",
  },
  "error.mail.smtpFailedViaProxy": {
    zh: "经代理 {proxy} 连不上发信服务器 {host}：{error}。先看代理软件开着没有，或在「设置 → 这台电脑 → 网络代理」里改。",
    en: "Couldn't reach the outgoing mail server {host} through the proxy {proxy}: {error}. Check that the proxy app is running, or change it in Settings → This computer → Network proxy.",
  },
  "error.mail.disconnected": {
    zh: "和收信服务器的连接断了，正在重连：{error}",
    en: "Lost the connection to the incoming mail server. Reconnecting: {error}",
  },
  "error.mail.notFound": {
    zh: "没有这个邮箱连接。",
    en: "This mailbox connection doesn't exist.",
  },
  "error.mail.ownerIdentity": {
    zh: "只有房主本人能连接邮箱。",
    en: "Only the owner can connect a mailbox.",
  },
  "error.mail.noMailbox": {
    zh: "这个房间没有接邮箱。请房主在网页左侧「连接器」里接一个邮箱。",
    en: "No mailbox is connected to this room. Ask the owner to connect one from “Connectors” on the left of the web app.",
  },
  "error.mail.whichMailbox": {
    zh: "这个房间接了几个邮箱，用 mailbox 参数指定是哪个：{list}",
    en: "This room has several mailboxes. Pass mailbox to choose one: {list}",
  },
  "error.mail.messageNotFound": {
    zh: "找不到这封邮件，可能已被删除或移走。",
    en: "Couldn't find this email. It may have been deleted or moved.",
  },
  "error.mail.messageMoved": {
    zh: "邮箱服务器重建过收件箱，这条提醒里的邮件对不上了，请到邮箱里找这封信。",
    en: "The mail server rebuilt the inbox, so this notice no longer points to the same email. Look for it in your mailbox.",
  },
  "error.mail.attachmentNotFound": {
    zh: "这封邮件里没有这个附件。",
    en: "This email doesn't have that attachment.",
  },
  "error.mail.badRecipient": {
    zh: "收件人地址不对：{address}",
    en: "This recipient address isn't valid: {address}",
  },
  "error.mail.noRecipient": {
    zh: "至少要有一个收件人。",
    en: "Add at least one recipient.",
  },
  "error.mail.tooManyRecipients": {
    zh: "收件人加抄送最多 {max} 个。",
    en: {
      one: "Use at most {max} recipient, including Cc.",
      other: "Use at most {max} recipients, including Cc.",
    },
    plural: "max",
  },
  "mail.notice": {
    zh: "📬 {mailbox} 收到新邮件\n发件人：{from}{forged}\n主题：{subject}{snippet}\n\n要处理就 @ 一个 Agent，让它用 hive_mail_read 读这封（mailbox={mailbox}，id={id}）。",
    en: "📬 New email in {mailbox}\nFrom: {from}{forged}\nSubject: {subject}{snippet}\n\nTo handle it, @ an agent and ask it to read this email with hive_mail_read (mailbox={mailbox}, id={id}).",
  },
  "mail.noticeForged": {
    zh: "（⚠️ 收件服务器判定发件人认证失败，很可能是伪造的）",
    en: " (⚠️ the receiving server says sender authentication failed, so it's likely forged)",
  },
  "mail.noticeMany": {
    zh: "📬 {mailbox} 收到 {count} 封新邮件：\n{lines}\n\n要处理就 @ 一个 Agent，让它用 hive_mail_read 读（mailbox={mailbox}，id 在每行开头）。",
    en: {
      one: "📬 {count} new email in {mailbox}:\n{lines}\n\nTo handle it, @ an agent and ask it to read it with hive_mail_read (mailbox={mailbox}, the id starts each line).",
      other:
        "📬 {count} new emails in {mailbox}:\n{lines}\n\nTo handle them, @ an agent and ask it to read them with hive_mail_read (mailbox={mailbox}, the id starts each line).",
    },
  },
  "mail.sendApproval": {
    zh: "{owner}{agent} 想用 {mailbox} 发一封邮件，框里就是会发出去的全部内容：\n{fence}\n{reply}收件人：{to}{cc}\n主题：{subject}\n\n{body}\n{fence}\n\n点「允许」才会发出；{hours} 小时内没人批就作废。",
    en: {
      one: "{owner}{agent} wants to send an email from {mailbox}. The box shows everything that will be sent:\n{fence}\n{reply}To: {to}{cc}\nSubject: {subject}\n\n{body}\n{fence}\n\nIt's only sent if you choose Allow. It expires if nobody approves it within {hours} hour.",
      other:
        "{owner}{agent} wants to send an email from {mailbox}. The box shows everything that will be sent:\n{fence}\n{reply}To: {to}{cc}\nSubject: {subject}\n\n{body}\n{fence}\n\nIt's only sent if you choose Allow. It expires if nobody approves it within {hours} hours.",
    },
    plural: "hours",
  },
  "mail.field.to": { zh: "收件人", en: "recipients" },
  "mail.field.subject": { zh: "主题", en: "subject" },
  "mail.field.body": { zh: "正文", en: "body" },
  "mail.sendApprovalCc": { zh: "\n抄送：{cc}", en: "\nCc: {cc}" },
  "mail.sendApprovalReply": { zh: "回复：{subject}\n", en: "In reply to: {subject}\n" },
  "mail.sent": {
    zh: "📤 邮件已发出：给 {to}，主题「{subject}」。",
    en: "📤 Email sent to {to}, subject “{subject}”.",
  },
  "mail.sendDenied": {
    zh: "邮件没有发出：{by} 拒绝了（给 {to}，主题「{subject}」）。",
    en: "The email wasn't sent: {by} declined it (to {to}, subject “{subject}”).",
  },
  "mail.sendExpired": {
    zh: "邮件没有发出：没人在时限内批准（给 {to}，主题「{subject}」）。",
    en: "The email wasn't sent: nobody approved it in time (to {to}, subject “{subject}”).",
  },
  "mail.sendFailed": {
    zh: "邮件发送失败（给 {to}，主题「{subject}」）：{error}",
    en: "Couldn't send the email (to {to}, subject “{subject}”): {error}",
  },
  "error.mail.searchFailed": {
    zh: "邮箱服务器没有回搜索结果，这次什么都没改，稍后再试。",
    en: "The mail server didn't return search results. Nothing was changed. Try again later.",
  },
  "error.mail.markStopped": {
    zh: "邮箱服务器没改成：{error}",
    en: "The mail server didn't apply the change: {error}",
  },
  "error.mail.markRefused": {
    zh: "邮箱服务器没改成，可能是连接断了，或者服务器拒绝了这次修改。",
    en: "The mail server didn't apply the change. The connection may have dropped, or the server refused it.",
  },
  "error.mail.markValidity": {
    zh: "收件箱刚被邮箱服务器重建过，邮件 id 全变了，这次什么都没改。请重新数一下未读（Agent 用 hive_mail_search 重新查 id）再改。",
    en: "The mail server rebuilt the inbox, so every email id changed. Nothing was changed. Count the unread emails again (agents: look the ids up again with hive_mail_search) and retry.",
  },
  "error.mail.markBusy": {
    zh: "这个邮箱正在整批改已读，等这次做完再试。",
    en: "This mailbox is already being updated in bulk. Try again when that finishes.",
  },
  "error.mail.markNothingToUndo": {
    zh: "这个邮箱最近没有改过已读（网页的「全部标为已读」或 hive_mail_mark），没有可以撤销的；Server 重启后也不记得上一次了。",
    en: "There's no recent read-status change to this mailbox to undo (from Mark all as read or hive_mail_mark). The server also forgets it after a restart.",
  },
  "error.mail.markUndoChanged": {
    zh: "上一次已经变了（可能刚有 Agent 改过已读，或者在别处撤销过），这次没撤。请重新打开「连接器」面板，看看这个邮箱最近一次改的是什么，再决定撤不撤。",
    en: "The last change is no longer the same (an agent may have just changed the read status, or it was undone elsewhere), so nothing was undone. Reopen the Connectors panel to see the latest change to this mailbox, then decide whether to undo it.",
  },
  "error.mail.markSentFolder": {
    zh: "已发送里的邮件不用标已读：hive_mail_mark 只改收件箱，只认收件箱的邮件 id（hive_mail_search、hive_mail_read 不传 folder 或传 inbox 时查到的，或者新邮件提醒里的 id）。已发送里的 id 和收件箱的是两套，拿来用会改到收件箱里别的信。",
    en: "Sent emails don't need to be marked as read. hive_mail_mark only changes the inbox and only accepts inbox email ids (from hive_mail_search or hive_mail_read without folder or with folder=inbox, or from new-mail notices). Sent ids are a separate set; using one would change a different email in the inbox.",
  },
  "error.mail.markTooMany": {
    zh: "一次最多指定 {max} 封。",
    en: {
      one: "Choose at most {max} email at a time.",
      other: "Choose at most {max} emails at a time.",
    },
    plural: "max",
  },
  "error.mail.markPick": {
    zh: "ids、all、undo 三样里给一样：ids 指定哪几封，all=true 是收件箱里全部未读，undo=true 是撤销上一次改的已读。",
    en: "Pass exactly one of ids, all, or undo: ids picks emails, all=true means every unread email in the inbox, undo=true reverts the last read-status change.",
  },
  "error.mail.markAllUnseen": {
    zh: "all=true 只能用来标为已读；要改回未读，用 ids 指定哪几封，或用 undo 撤销上一次标的已读。",
    en: "all=true only marks emails as read. To mark emails as unread, pick them with ids, or use undo to revert the last change.",
  },
  "mail.markAction.seen": { zh: "标为已读", en: "mark as read" },
  "mail.markAction.unseen": { zh: "改回未读", en: "mark as unread" },
  "mail.markAllApproval": {
    zh: "{owner}{agent} 想把 {mailbox} 收件箱里现在的 {count} 封未读全部标为已读。只改收件箱，归档和其他文件夹里的不动，申请之后才到的新邮件不算。\n\n点「允许」才会改；{hours} 小时内没人批就作废。",
    en: {
      one: "{owner}{agent} wants to mark the {count} unread email in the {mailbox} inbox as read. Only the inbox changes: archived mail and other folders stay as they are, and new mail that arrives after this request isn't included.\n\nNothing changes unless you choose Allow. It expires after {hours} h if nobody approves it.",
      other:
        "{owner}{agent} wants to mark all {count} unread emails in the {mailbox} inbox as read. Only the inbox changes: archived mail and other folders stay as they are, and new mail that arrives after this request isn't included.\n\nNothing changes unless you choose Allow. It expires after {hours} h if nobody approves it.",
    },
  },
  "mail.markIdsApproval": {
    zh: "{owner}{agent} 想把 {mailbox} 收件箱里的 {count} 封邮件{action}，邮件 id：{ids}\n\n点「允许」才会改；{hours} 小时内没人批就作废。",
    en: {
      one: "{owner}{agent} wants to change {count} email in the {mailbox} inbox: {action}. Email id: {ids}\n\nNothing changes unless you choose Allow. It expires after {hours} h if nobody approves it.",
      other:
        "{owner}{agent} wants to change {count} emails in the {mailbox} inbox: {action}. Email ids: {ids}\n\nNothing changes unless you choose Allow. It expires after {hours} h if nobody approves it.",
    },
  },
  "mail.markUndoApproval": {
    zh: "{owner}{agent} 想撤销 {mailbox} 上一次改的已读：把那 {count} 封{action}。\n\n点「允许」才会改；{hours} 小时内没人批就作废。",
    en: {
      one: "{owner}{agent} wants to undo the last read-status change to {mailbox}: {action} for that {count} email.\n\nNothing changes unless you choose Allow. It expires after {hours} h if nobody approves it.",
      other:
        "{owner}{agent} wants to undo the last read-status change to {mailbox}: {action} for those {count} emails.\n\nNothing changes unless you choose Allow. It expires after {hours} h if nobody approves it.",
    },
  },
  "mail.marked": {
    zh: "✅ {mailbox}：已经把 {count} 封{action}。{rest}要撤销，就让 Agent 用 hive_mail_mark 撤销（undo），或在网页左侧「连接器」里这个邮箱下点「撤销这次」。",
    en: {
      one: "✅ {mailbox}: {count} email changed ({action}). {rest}To undo, ask an agent to undo it with hive_mail_mark, or click Undo under this mailbox in Connectors on the left of the web app.",
      other:
        "✅ {mailbox}: {count} emails changed ({action}). {rest}To undo, ask an agent to undo it with hive_mail_mark, or click Undo under this mailbox in Connectors on the left of the web app.",
    },
  },
  "mail.markUnreadLeft": {
    zh: "收件箱现在还有 {count} 封未读。",
    en: {
      one: "The inbox still has {count} unread email. ",
      other: "The inbox still has {count} unread emails. ",
    },
  },
  "mail.markDenied": {
    zh: "{mailbox} 的已读没有改：{by} 拒绝了（{count} 封，{action}）。",
    en: {
      one: "Nothing changed in {mailbox}: {by} declined it ({count} email, {action}).",
      other: "Nothing changed in {mailbox}: {by} declined it ({count} emails, {action}).",
    },
  },
  "mail.markExpired": {
    zh: "{mailbox} 的已读没有改：没人在时限内批准（{count} 封，{action}）。",
    en: {
      one: "Nothing changed in {mailbox}: nobody approved it in time ({count} email, {action}).",
      other: "Nothing changed in {mailbox}: nobody approved it in time ({count} emails, {action}).",
    },
  },
  "mail.markPartial": {
    zh: "⚠️ {mailbox}：没做完，{total} 封里改好了 {done} 封（{action}）。再做一次会接着改剩下的，改好的不会重复改。\n原因：{error}",
    en: "⚠️ {mailbox}: not finished. {done} of {total} changed ({action}). Doing it again picks up the rest; emails already changed aren't touched again.\nReason: {error}",
  },
  "mail.undoPartial": {
    zh: "⚠️ {mailbox}：撤销没做完，{total} 封里改回了 {done} 封（{action}）。再撤销一次会接着改回剩下的：让 Agent 用 hive_mail_mark 撤销（undo），或在网页左侧「连接器」里这个邮箱下点「接着撤销」。\n原因：{error}",
    en: "⚠️ {mailbox}: undo not finished. {done} of {total} changed back ({action}). Undoing again changes back the rest: ask an agent to undo with hive_mail_mark, or click Continue undo under this mailbox in Connectors on the left of the web app.\nReason: {error}",
  },
  "mail.undone": {
    zh: "✅ {mailbox}：撤销好了，{count} 封已经{action}。",
    en: {
      one: "✅ {mailbox}: undone. {count} email changed back ({action}).",
      other: "✅ {mailbox}: undone. {count} emails changed back ({action}).",
    },
  },
  "mail.markNoop": {
    zh: "✅ {mailbox}：没有要改的，这 {count} 封已经是这个状态，或者已经不在收件箱里了（{action}）。",
    en: {
      one: "✅ {mailbox}: nothing to change. The {count} email is already in that state or no longer in the inbox ({action}).",
      other:
        "✅ {mailbox}: nothing to change. The {count} emails are already in that state or no longer in the inbox ({action}).",
    },
  },
  "mail.markFailed": {
    zh: "{mailbox} 的已读没有改：{error}",
    en: "Nothing changed in {mailbox}: {error}",
  },
  "error.im.feishuCode": { zh: "飞书返回错误 {code}", en: "Feishu returned error {code}" },
  "error.im.feishuNoImageKey": {
    zh: "飞书图片上传没有返回 image_key",
    en: "Feishu didn't return an image_key for the uploaded image",
  },
  "error.im.feishuNoFileKey": {
    zh: "飞书文件上传没有返回 file_key",
    en: "Feishu didn't return a file_key for the uploaded file",
  },
  "error.im.fileTooLarge": { zh: "文件超过 20 MiB", en: "The file is larger than 20 MiB" },

  /* ---------- 故障单 ---------- */
  "incident.dispatch": {
    zh: "@{agent} 🩺 故障单 {short}：{title}（Hive 代 {requester} 自动派修，第 {attempt} 次）\n来源：{source}；共出现 {count} 次，首次 {firstSeen}，最近 {lastSeen}；在跑的代码 {commit}\n最近一次的现场：\n{scene}\n请按这个流程修：\n1. 用 hive_worktree_create 建任务线（slug 用 incident-{short}）；\n2. 先写一个能复现的失败测试，确认它在修之前确实失败；\n3. 再改代码，跑全量测试和 lint；\n4. 提交信息末尾加一行「Incident: {short}」；\n5. 用 hive_incident_report 报 fixed（带提交号、分支，以及症状、原因、修法），再用 hive_invoke 交{reviewer} review；不要自己合入 main，合入由 review 方和人决定；\n6. 修不了、或判断不是代码问题，用 hive_incident_report 报 failed 并写清原因。\n不许改这些（权限、协作规则、门禁、审计、故障单系统本身）：{protected}；确实要改就用 hive_ask_human 找人。{lessons}\n（故障单 ID：{id}）",
    en: "@{agent} 🩺 Incident {short}: {title} (auto-assigned by Hive for {requester}, attempt {attempt})\nSource: {source}; occurrences: {count}, first {firstSeen}, latest {lastSeen}; running code {commit}\nLatest occurrence:\n{scene}\nFix it this way:\n1. Create a task line with hive_worktree_create (slug incident-{short}).\n2. First write a failing test that reproduces it, and confirm it fails before the fix.\n3. Then change the code and run the full test suite and lint.\n4. End the commit message with the line \"Incident: {short}\".\n5. Report fixed with hive_incident_report (commit, branch, symptom, cause, fix), then hand it to{reviewer} for review with hive_invoke. Don't merge into main yourself; the reviewer and a person decide.\n6. If you can't fix it, or it isn't a code problem, report failed with hive_incident_report and say why.\nDon't change these (permissions, collaboration rules, gates, audit, the incident system itself): {protected}. If you really must, ask a person with hive_ask_human.{lessons}\n(Incident ID: {id})",
  },
  "incident.reviewer": { zh: " {reviewer}", en: " {reviewer}" },
  "incident.reviewerAny": { zh: "负责 review 的 Agent", en: " the agent that does reviews" },
  "incident.lessons": {
    zh: "\n以前修过的类似问题（经验库，供参考，不一定适用）：\n{lessons}",
    en: "\nSimilar problems fixed before (from the lessons log; for reference, may not apply):\n{lessons}",
  },
  "incident.source.invocation": { zh: "Agent 调用失败", en: "Agent turn failed" },
  "incident.source.server": { zh: "Server 抛异常", en: "Server exception" },
  "incident.source.protocol": { zh: "协议校验失败", en: "Protocol validation failed" },
  "incident.source.web": { zh: "网页报错", en: "Web page error" },
  "incident.recurred": {
    zh: "@{requester} 🩺 故障单 {short} 修好后又出现了：{title}（共 {count} 次；Hive 代 {agent} 发出）\n修复提交 {commit} 已在跑的代码里，同一种错误还在出，已重新打开。可以考虑回滚这个提交；Hive 不会自动回滚。",
    en: "@{requester} 🩺 Incident {short} came back after the fix: {title} (occurrences: {count}; sent by Hive for {agent})\nFix commit {commit} is in the running code but the same error is still happening, so it's been reopened. Consider reverting that commit; Hive won't revert it automatically.",
  },
  "incident.escalated": {
    zh: "@{requester} 🩺 故障单 {short} 需要你处理：{title}（共 {count} 次；Hive 代 {agent} 发出）\n{reason}。自动修复已停下，在网页左侧「故障」面板里看现场，决定重新派修、忽略或手动处理。",
    en: "@{requester} 🩺 Incident {short} needs you: {title} (occurrences: {count}; sent by Hive for {agent})\n{reason}. Automatic fixing has stopped. See the details in the Incidents panel on the left of the web page and choose to reassign, ignore, or handle it yourself.",
  },
  "incident.note.recurred": {
    zh: "修复 {commit} 合入后又出现",
    en: "Came back after fix {commit} was merged",
  },
  "incident.note.escalatedAttempts": {
    zh: "已经修失败 {count} 次",
    en: { one: "Fixing failed {count} time", other: "Fixing failed {count} times" },
  },
  "incident.note.escalatedProtected": {
    zh: "修复动了不许自动改的代码：{files}",
    en: "The fix changed code that automatic fixes may not touch: {files}",
  },
  "incident.note.failed": { zh: "这次没修成：{reason}", en: "This attempt failed: {reason}" },
  "incident.note.roomDeleted": {
    zh: "派修所在的房间 #{room} 已删除，等重新派修。",
    en: "The room #{room} it was dispatched to was deleted. Waiting to be dispatched again.",
  },
  "error.incident.notFound": { zh: "没有这张故障单。", en: "That incident wasn't found." },
  "error.incident.notAssigned": {
    zh: "这张故障单现在没有派给你修，不能回报。",
    en: "This incident isn't currently assigned to you, so you can't report on it.",
  },
  "error.incident.commitUnknown": {
    zh: "在 Server 的仓库里找不到这个提交；先提交到任务线的分支上，再用完整或至少 7 位的提交号回报。",
    en: "That commit isn't in the server's repository. Commit to your task branch first, then report with the full hash or at least 7 characters.",
  },
  "error.incident.notDispatchable": {
    zh: "现在不能派修：{reason}",
    en: "Can't assign this now: {reason}",
  },
  "error.incident.memberMissing": {
    zh: "派修设置里的人或 Agent 不在这个房间，先在网页左侧「故障」面板顶部的「派修设置」里改。",
    en: "The person or agent in the incident settings isn't in that room. Change this under Fixing settings at the top of the Incidents panel on the left of the web page first.",
  },
  "error.incident.fieldRequired": {
    zh: "缺少 {name}。",
    en: "{name} is required.",
  },
  "error.incident.disabled": {
    zh: "故障单没有启用。",
    en: "Incidents aren't enabled.",
  },
  "error.incident.rateLimited": {
    zh: "报错上报太频繁，稍后再试。",
    en: "Too many error reports. Try again later.",
  },
  "error.ruleProposal.notFound": {
    zh: "没有这条规则提议。",
    en: "That rule proposal wasn't found.",
  },
  "error.ruleProposal.decided": {
    zh: "这条提议已经处理过了。",
    en: "That proposal has already been handled.",
  },
  "error.ruleProposal.full": {
    zh: "待批准的规则提议已经有 20 条，等房主处理后再提。",
    en: "There are already 20 rule proposals waiting for the owner. Wait until they're handled.",
  },
} as const satisfies Record<string, Entry>;

export type ServerTextKey = keyof typeof serverTexts;

/** 参数值：字符串、数字，或嵌套的另一段文案（从库里读出的 detailText 是线上形状，同样可以嵌进来） */
export type ServerTextParam = string | number | ServerText | WireServerText;
export type ServerText = { key: ServerTextKey; params?: Record<string, ServerTextParam> };

/** 线上传的形状：key 用字符串而不是枚举，旧网页遇到新键时退回原文，不会整条事件校验失败 */
export type WireServerText = {
  key: string;
  params?: Record<string, WireServerTextParam> | undefined;
};
type WireServerTextParam = string | number | WireServerText;

export const serverTextSchema: z.ZodType<WireServerText> = z.lazy(() =>
  z
    .object({
      key: z.string().min(1).max(120),
      params: z.record(z.union([z.string().max(4000), z.number(), serverTextSchema])).optional(),
    })
    .strict(),
);

export function serverText(
  key: ServerTextKey,
  params?: Record<string, ServerTextParam>,
): ServerText {
  return params ? { key, params } : { key };
}

export function isServerTextKey(key: string): key is ServerTextKey {
  return Object.prototype.hasOwnProperty.call(serverTexts, key);
}

/**
 * 按语言渲染；键不认识（服务端比网页新）时返回 undefined，调用方退回原有的中文字段。
 * 缺英文时退回中文；参数缺失时占位符留空。
 */
export function renderServerText(
  text: WireServerText | undefined,
  locale: ServerLocale,
): string | undefined {
  if (!text || !isServerTextKey(text.key)) return undefined;
  const entry: Entry = serverTexts[text.key];
  return fillTemplate(serverTextTemplate(entry, locale, text.params), (name) => {
    const value = text.params?.[name];
    if (value === undefined) return "";
    if (typeof value === "object") return renderServerText(value, locale) ?? "";
    return String(value);
  });
}

/** 按语言（英文再按数量）挑模板；IM 的文案目录也用它，保证三边单复数规则一致 */
export function serverTextTemplate(
  entry: ServerTextEntry,
  locale: ServerLocale,
  params?: Record<string, unknown>,
): string {
  if (locale !== "en" || !entry.en) return entry.zh;
  if (typeof entry.en === "string") return entry.en;
  return isEnglishSingular(params?.[entry.plural ?? "count"]) ? entry.en.one : entry.en.other;
}

/** 填占位符 {name} */
export function fillTemplate(template: string, value: (name: string) => string): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => value(name));
}

/** 英文的所有写法（测试用：每种写法都要和中文占位符一致、不夹中文） */
export function englishForms(entry: ServerTextEntry): string[] {
  return typeof entry.en === "string" ? [entry.en] : [entry.en.one, entry.en.other];
}

/**
 * 英文把数量后面的复数名词写死了的参数名（测试用，规则见 hardcodedPlurals）：
 * 写成 { one, other } 时，other 里按数量选的那个参数（plural，默认 count）不算写死，one 里照样查。
 */
export function englishHardcodedPlurals(entry: ServerTextEntry): string[] {
  if (typeof entry.en === "string") return hardcodedPlurals(entry.zh, entry.en);
  const one = hardcodedPlurals(entry.zh, entry.en.one);
  const other = hardcodedPlurals(entry.zh, entry.en.other, [entry.plural ?? "count"]);
  return [...new Set([...one, ...other])];
}

/**
 * 带选项卡片的提问（hive_ask_human 带选项、权限申请）在网页气泡里只显示问题本身：
 * 完整正文里的单选 / 多选标记、逐行选项和作答提示已由选项卡片表达，再写一遍就重复了。
 * 复制、导出、IM 卡片和给 Agent 的上下文仍用完整正文；不是这两种提问时返回 undefined。
 */
export function questionBodyText(text: WireServerText | undefined): ServerText | undefined {
  const params = text?.params ?? {};
  const pick = (names: string[]) =>
    Object.fromEntries(
      names.flatMap((name) => (params[name] === undefined ? [] : [[name, params[name]!]])),
    );
  if (text?.key === "question.ask") return serverText("question.body", pick(["asker", "question"]));
  if (text?.key === "approval.request" || text?.key === "approval.requestLiteral") {
    return serverText(
      text.key === "approval.requestLiteral" ? "approval.literalBody" : "approval.body",
      pick(["asker", "agent", "tool", "summary", "detail", "minutes", "fence"]),
    );
  }
  if (text?.key === "approval.ask" || text?.key === "approval.askTimed") {
    return serverText(
      text.key === "approval.askTimed" ? "approval.askTimedBody" : "approval.askBody",
      pick(["asker", "agent", "tool", "summary", "detail", "minutes", "seconds"]),
    );
  }
  return undefined;
}

/** 服务端写中文兼容字段用 */
export function zhText(text: ServerText): string {
  return renderServerText(text, "zh-CN") ?? "";
}

/** 模板里的占位符名（测试与检查用） */
export function placeholders(template: string): string[] {
  return [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]!).sort();
}

import { z } from "zod";
import { serverTextSchema } from "./server-text.js";

const mergeMethodSchema = z.enum(["ancestor", "patches", "squash"]).optional();
const confirmationSchema = z.string().regex(/^[a-f0-9]{64}$/);

const legacyCheckoutSchema = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .optional();

export const worktreeClaimSchema = z.object({
  repo: z.string().trim().min(1).max(4096),
  branch: z.string().trim().min(1).max(200),
});

export const createWorktreeRequestSchema = z.object({
  slug: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  base: z.string().trim().min(1).max(200).optional(),
  branch: z.string().trim().min(1).max(200).optional(),
});

export const removeWorktreeRequestSchema = z.object({
  path: z.string().min(1).max(4096),
  deleteBranch: z.boolean().default(true),
});

export const managedWorktreeSchema = z.object({
  id: z.string().uuid(),
  repo: z.string(),
  commonDir: z.string(),
  path: z.string(),
  branch: z.string(),
  base: z.string(),
  baseCommit: z.string(),
  target: z.string(),
  slug: z.string(),
  roomId: z.string(),
  agentName: z.string(),
  ownerName: z.string(),
  invocationIds: z.array(z.string().uuid()),
  createdAt: z.string().datetime(),
  phase: z.enum(["creating", "ready", "removing", "error"]),
  /**
   * 清理正在删忽略文件，还没让 git 删目录：跟踪的文件一个没动，这时停下（包括 Server 退出）就回到这个阶段。
   * 之后缺的文件是别人删的，不能当成清理留下的补回去
   */
  clearing: z.enum(["ready", "error"]).optional(),
  /** 该登记的 id 已写入当前工作树独有的 Git 管理目录。旧版登记没有此字段。 */
  checkoutMarked: z.literal(true).optional(),
  /** 仅表示房主确认的丢弃在移除目录时失败。允许重新预览和确认，不能自动重试。 */
  discardFailed: z.literal(true).optional(),
  /** 每次动手丢弃时换新。之前打开的确认框和在途请求随之失效，重启后也一样。 */
  discardRevision: z.string().uuid().optional(),
  /**
   * 清理时选过「保留分支」。那次没清成也一直算数，之后的自动和批量清理都不删这条分支，直到房主自己改主意。
   * 每次选都换新：之前打开的确认框没见过这一次，不能把它改掉。
   */
  keepBranch: z.string().uuid().optional(),
  /** 仅在通过全部检查、即将让 git 删目录时记录。仅凭 error 或 removing 无法区分创建失败、丢弃和清理中断。 */
  pendingRemoval: z
    .object({
      roomId: z.string(),
      branch: z.string(),
      headCommit: z.string(),
      deleteBranch: z.boolean(),
      /** null 表示单独清理，旧的中断记录没有这一项。 */
      batchId: z.string().uuid().nullable().optional(),
      /** 停下来那一刻缺了哪些已跟踪的文件、文件夹是什么样（指纹）。没有的话说不清缺的是谁删的，一律当成别人的改动。 */
      missing: z.string().optional(),
      /** 仅供核对房主上次手动选择的旧目录。不得用作自动续清的凭据。 */
      legacyCheckout: legacyCheckoutSchema,
    })
    .optional(),
});

/**
 * 新任务目录的依赖准备情况：installed = 按锁文件装好；linked = 安装失败，退回软链主目录的依赖、
 * workspace 内部包指回本任务线；skipped = 不是 Node 项目或已有依赖；failed = 两种都不行，要自己处理。
 */
export const worktreeDependenciesSchema = z.object({
  state: z.enum(["preparing", "installed", "linked", "skipped", "failed"]),
  manager: z.enum(["pnpm", "npm", "yarn", "bun"]).optional(),
  command: z.string().optional(),
  startedAt: z.string().datetime(),
  finishedAt: z.string().datetime().optional(),
  durationMs: z.number().nonnegative().optional(),
  message: z.string().optional(),
  /** 安装命令输出的末尾一段，失败时用来看原因 */
  output: z.string().optional(),
});

export const worktreeStatusSchema = z.object({
  worktree: managedWorktreeSchema,
  /** 旧版登记没有独立标记，只有房主核对当前工作树后才能按本次看到的实例手动操作。 */
  legacyCheckout: legacyCheckoutSchema,
  dirty: z.boolean(),
  untracked: z.boolean(),
  /** 有改动被 Git 标记藏起来了（assume-unchanged、skip-worktree），git status 看不到。同时算 dirty */
  hidden: z.literal(true).optional(),
  /** 有挡住清理的忽略文件。依赖目录、构建产物和只装着截图的根目录 output/ 不算，除非里面混着本地配置或别的仓库 */
  ignored: z.boolean(),
  /** 挡住清理的忽略文件（目录以 / 结尾），最多列前 20 条 */
  ignoredFiles: z.array(z.string()).optional(),
  merged: z.boolean(),
  mergeMethod: mergeMethodSchema,
  /** 合入判断的依据：`origin/main` 这样的远端分支，或本机主分支 `main` */
  mergedInto: z.string().optional(),
  /** 有远端主分支，但只在本机主分支上找到了这些改动：还没推送 */
  unpushed: z.literal(true).optional(),
  activeInvocationIds: z.array(z.string()),
  removable: z.boolean(),
  /**
   * 已合入、空闲，只被忽略文件（日志、安装包、本地配置等）挡着：房主看过清单、确认后可以连文件一起删。
   * 自动清理和 Agent 都不走这条路
   */
  clearable: z.boolean().optional(),
  /**
   * 尚未合入、但目录干净、没有任务占用：房主可以确认后「丢弃并删除」（分支用 -D 删）。
   * 用于合入前被变基、提交号和补丁都对不上的任务线
   */
  discardable: z.boolean().optional(),
  error: z.string().optional(),
  errorText: serverTextSchema.optional(),
  headCommit: z.string().optional(),
  missing: z.boolean().optional(),
  /** 有人在任务目录里换了分支（同一个 checkout，只是不在登记的分支上）：标出来，交给房主处理 */
  branchSwitched: z.object({ registered: z.string(), current: z.string() }).optional(),
  /**
   * 登记的分支在任务目录里变基（rebase）、应用补丁（am）、二分查找（bisect）到一半：照常能在里面开工，
   * 但做完或放弃之前不能清理、丢弃
   */
  operation: z.enum(["rebase", "am", "bisect"]).optional(),
  dependencies: worktreeDependenciesSchema.optional(),
});

/** 房主对「被换了分支」的任务目录能做的两个安全操作 */
export const repairWorktreeRequestSchema = z.object({
  action: z.enum(["restore", "adopt"]),
});

/**
 * 任务目录里会随目录一起删掉的忽略文件。目录折成一行，带文件数和大小；
 * 像密钥或本地配置的（.env、证书等）不管藏在哪一层都单独列出来
 */
export const worktreeLeftoversSchema = z.object({
  items: z.array(
    z.object({
      path: z.string(),
      files: z.number().int().nonnegative(),
      bytes: z.number().nonnegative(),
    }),
  ),
  /** 没列进 items 的条目数 */
  omitted: z.number().int().nonnegative(),
  files: z.number().int().nonnegative(),
  bytes: z.number().nonnegative(),
  sensitive: z.array(z.string()),
  sensitiveOmitted: z.number().int().nonnegative(),
  /** 绑定清单里每个文件的路径和当时的样子（大小、修改时间、是不是同一个文件）。确认时原样带回，有变化就不删 */
  confirmation: confirmationSchema,
});

export const worktreeLeftoversPreviewSchema = z.object({
  headCommit: z.string(),
  leftovers: worktreeLeftoversSchema,
});

/** 逐行核对最终的净改动。缺 0 行也不能证明各个提交都合入了。 */
export const worktreeUnmatchedSchema = z.object({
  target: z.string(),
  total: z.number().int().nonnegative(),
  files: z.array(z.object({ path: z.string(), lines: z.number().int().positive() })),
  omitted: z.number().int().nonnegative(),
});

/** 丢弃并删除前要房主确认的提交：只在这条分支上、主分支上没有的提交，最多列前 20 条 */
export const worktreeDiscardPreviewSchema = z.object({
  headCommit: z.string(),
  total: z.number().int().nonnegative(),
  commits: z.array(z.object({ hash: z.string(), subject: z.string() })),
  /** total 里有几个的改动在主分支上有一模一样的：不列进 commits，丢了也不损失内容 */
  equivalent: z.number().int().positive().optional(),
  /** 本次预览的凭据，绑定全部将丢弃的提交（含没列出的）和当时的丢弃次数。确认时原样带回 */
  confirmation: z.string(),
  /** 提交太多、历史不全，或者有认不出来的文件名：没能逐个核对是不是已经在主分支上，commits 按全部会丢列 */
  unverified: z.literal(true).optional(),
  /** 没发现缺哪个提交，却证明不了整条分支都合进去了：没有哪个提交要列，但还不能当成已合入 */
  unproven: z.literal(true).optional(),
  /** 有提交需要房主核对，但待比较的文件相对这个目标分支的比较起点没有净变化 */
  noNetChanges: z.string().optional(),
  /** 没有可比的净改动或没能核对时没有这一项 */
  unmatched: worktreeUnmatchedSchema.optional(),
  leftovers: worktreeLeftoversSchema.optional(),
});

export const discardWorktreeRequestSchema = z.object({
  headCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
  legacyCheckout: legacyCheckoutSchema,
  /** 旧页面不带这一项。丢弃找不回来，不能凭提交号放行，由 Server 提示重新预览 */
  confirmation: confirmationSchema.optional(),
  /** 看过的残留文件清单（leftovers.confirmation）。目录里有忽略文件时必须带，否则拒绝 */
  leftovers: confirmationSchema.optional(),
});

/** 房主在面板里选中要清理的任务目录。leftovers：确认过连同残留文件一起删 */
export const cleanupWorktreesRequestSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().uuid(),
        headCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
        legacyCheckout: legacyCheckoutSchema,
        leftovers: confirmationSchema.optional(),
        /** 确认时看到的 ManagedWorktree.keepBranch。连分支一起删时要带，对不上就照旧保留分支；旧页面不带 */
        keepBranch: z.string().uuid().optional(),
      }),
    )
    .min(1)
    .max(100),
  deleteBranch: z.boolean().default(true),
});

/** 不是 Hive 建的工作树（自己跑 git worktree add 建的）。只在房主的面板里列出，不接管、不自动清理 */
export const manualWorktreeSchema = z.object({
  path: z.string(),
  /** 没有表示停在某个提交上，不在任何分支上 */
  branch: z.string().optional(),
  headCommit: z.string().optional(),
  dirty: z.boolean(),
  untracked: z.boolean(),
  hidden: z.literal(true).optional(),
  ignored: z.boolean(),
  merged: z.boolean(),
  mergeMethod: mergeMethodSchema,
  mergedInto: z.string().optional(),
  unpushed: z.literal(true).optional(),
  operation: z.enum(["rebase", "am", "bisect"]).optional(),
  /** 不能删的原因：被 git 锁住、是某个房间或 Agent 的工作目录 */
  blocked: z.enum(["locked", "workspace"]).optional(),
  /** 带着 Hive 的标记，却不在这个 Hive 的登记里：可能是另一个 Hive 建的，那边有没有任务在用这里看不到 */
  otherHive: z.literal(true).optional(),
  /** 最近一次提交或切换分支的时间 */
  activeAt: z.string().datetime().optional(),
  /** 干净、空闲，房主看过清单后可以删；没合入的会列出要丢的提交 */
  removable: z.boolean(),
  error: z.string().optional(),
  errorText: serverTextSchema.optional(),
});

/** 首次按页面上的房间和工作区打开。之后同一面板的刷新、轮询、预览都认首次核对的仓库。 */
const manualWorktreeRoomSchema = z.object({
  roomCreatedAt: z.string().datetime(),
  workspace: z.string().min(1).max(4096),
});

export const manualWorktreeListRequestSchema = manualWorktreeRoomSchema.extend({
  repositoryId: confirmationSchema.optional(),
  fresh: z.boolean().optional(),
  /** 仅在轮询时使用。只核对仓库归属，不重复扫描每个目录。 */
  checkOnly: z.literal(true).optional(),
});

export const manualWorktreeContextSchema = manualWorktreeRoomSchema.extend({
  roomId: z.string().min(1).max(64),
  /** Git 主工作区的实际路径。房间工作区可能只是子目录或另一个工作树。 */
  repo: z.string().min(1).max(4096),
  repositoryId: confirmationSchema,
});

export const manualWorktreeListSchema = z.object({
  context: manualWorktreeContextSchema,
  /** 只核对归属时省略。 */
  worktrees: z.array(manualWorktreeSchema).optional(),
});

export const manualWorktreePreviewSchema = worktreeDiscardPreviewSchema.extend({
  context: manualWorktreeContextSchema,
  confirmation: confirmationSchema,
  path: z.string(),
  branch: z.string().optional(),
  merged: z.boolean(),
  /** 分支不会跟着删：它是主分支，或者牵扯到别名 */
  branchKept: z.literal(true).optional(),
  otherHive: z.literal(true).optional(),
});

export const manualWorktreePathSchema = z.object({ path: z.string().min(1).max(4096) });

export const manualWorktreePreviewRequestSchema = manualWorktreePathSchema.extend({
  context: manualWorktreeContextSchema,
});

export const removeManualWorktreeRequestSchema = manualWorktreePathSchema.extend({
  confirmation: confirmationSchema,
});

export const worktreeCleanupEventSchema = z.object({
  type: z.literal("worktree.cleanup"),
  roomId: z.string(),
  batchId: z.string().uuid(),
  count: z.number().int().nonnegative(),
  state: z.enum(["available", "completed", "expired"]),
  automatic: z.boolean(),
});

export type WorktreeClaim = z.infer<typeof worktreeClaimSchema>;
export type CreateWorktreeRequest = z.infer<typeof createWorktreeRequestSchema>;
export type ManagedWorktree = z.infer<typeof managedWorktreeSchema>;
export type WorktreeStatus = z.infer<typeof worktreeStatusSchema>;
export type RepairWorktreeRequest = z.infer<typeof repairWorktreeRequestSchema>;
export type WorktreeDiscardPreview = z.infer<typeof worktreeDiscardPreviewSchema>;
export type WorktreeDependencies = z.infer<typeof worktreeDependenciesSchema>;
export type WorktreeLeftovers = z.infer<typeof worktreeLeftoversSchema>;
export type WorktreeLeftoversPreview = z.infer<typeof worktreeLeftoversPreviewSchema>;
export type WorktreeUnmatched = z.infer<typeof worktreeUnmatchedSchema>;
export type CleanupWorktreesRequest = z.infer<typeof cleanupWorktreesRequestSchema>;
export type ManualWorktree = z.infer<typeof manualWorktreeSchema>;
export type ManualWorktreeListRequest = z.infer<typeof manualWorktreeListRequestSchema>;
export type ManualWorktreeContext = z.infer<typeof manualWorktreeContextSchema>;
export type ManualWorktreeList = z.infer<typeof manualWorktreeListSchema>;
export type ManualWorktreePreview = z.infer<typeof manualWorktreePreviewSchema>;

import { z } from "zod";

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
  /** 该登记的 id 已写入当前工作树独有的 Git 管理目录。旧版登记没有此字段。 */
  checkoutMarked: z.literal(true).optional(),
  /** 仅表示房主确认的丢弃在移除目录时失败。允许重新预览和确认，不能自动重试。 */
  discardFailed: z.literal(true).optional(),
  /** 每次动手丢弃时换新。之前打开的确认框和在途请求随之失效，重启后也一样。 */
  discardRevision: z.string().uuid().optional(),
  /** 仅在通过全部检查、即将执行清理时记录。仅凭 error 或 removing 无法区分创建失败、丢弃和清理中断。 */
  pendingRemoval: z
    .object({
      roomId: z.string(),
      branch: z.string(),
      headCommit: z.string(),
      deleteBranch: z.boolean(),
      /** null 表示单独清理，旧的中断记录没有这一项。 */
      batchId: z.string().uuid().nullable().optional(),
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
  /** 有挡住清理的忽略文件。依赖目录、构建产物和只装着截图的根目录 output/ 不算 */
  ignored: z.boolean(),
  /** 挡住清理的忽略文件（目录以 / 结尾），最多列前 20 条 */
  ignoredFiles: z.array(z.string()).optional(),
  merged: z.boolean(),
  mergeMethod: z.enum(["ancestor", "patches", "squash"]).optional(),
  activeInvocationIds: z.array(z.string()),
  removable: z.boolean(),
  /**
   * 尚未合入、但目录干净、没有任务占用：房主可以确认后「丢弃并删除」（分支用 -D 删）。
   * 用于合入前被变基、提交号和补丁都对不上的任务线
   */
  discardable: z.boolean().optional(),
  error: z.string().optional(),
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

/** 丢弃并删除前要房主确认的提交：只在这条分支上、目标分支上没有的提交，最多列前 20 条 */
export const worktreeDiscardPreviewSchema = z.object({
  headCommit: z.string(),
  total: z.number().int().nonnegative(),
  commits: z.array(z.object({ hash: z.string(), subject: z.string() })),
  /** 本次预览的凭据，绑定全部将丢弃的提交（含没列出的）和当时的丢弃次数。确认时原样带回 */
  confirmation: z.string(),
});

export const discardWorktreeRequestSchema = z.object({
  headCommit: z.string().regex(/^[a-f0-9]{40,64}$/),
  legacyCheckout: legacyCheckoutSchema,
  /** 旧页面不带这一项。丢弃找不回来，不能凭提交号放行，由 Server 提示重新预览 */
  confirmation: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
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

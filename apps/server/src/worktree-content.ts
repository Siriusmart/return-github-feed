import type { WorktreeUnmatched } from "@superhive/protocol";

type Git = typeof import("./worktrees.js").worktreeGit;

/**
 * 比目标分支上哪些版本：碰过同样文件的提交里，分支最后一次提交之后最早的一批（合入多半就在其中），加上最近的一批。
 * 推送前可能改过提交时间，往前放宽一天
 */
const AFTER_TIP = 50;
const NEWEST = 60;
const DATE_SLACK_SECONDS = 86_400;
const HISTORY_LIMIT = 5_000;
const FILE_LIMIT = 300;
/** 每批比几个版本：大多在最近几个里就能对上，不用全读 */
const CANDIDATE_BATCH = 8;
/** 一条命令最多读多少内容（git 输出有 16MB 上限），以及总共最多读多少；到顶就用已经比过的结果 */
const BATCH_BYTES = 8 * 1024 * 1024;
const TOTAL_BYTES = 64 * 1024 * 1024;
const LISTED_FILES = 20;

type Lines = Map<string, number>;

function countLines(text: string): Lines {
  const lines: Lines = new Map();
  for (const line of text.split("\n")) {
    const value = line.trim();
    if (value) lines.set(value, (lines.get(value) ?? 0) + 1);
  }
  return lines;
}

/**
 * 从 before 到 after 改过的行，有几行没体现在 now 里：加的行应当至少有 after 那么多，删的行应当至多剩 after 那么多。
 * 同一行挪了位置看不出来，所以这个结果只拿来给房主参考，不当成已合入的证据。
 */
export function unmatchedLines(before: Lines, after: Lines, now: Lines): number {
  let missing = 0;
  for (const line of new Set([...before.keys(), ...after.keys()])) {
    const from = before.get(line) ?? 0;
    const to = after.get(line) ?? 0;
    const have = now.get(line) ?? 0;
    if (to > from && have < to) missing += to - Math.max(have, from);
    else if (to < from && have > to) missing += Math.min(have, from) - to;
  }
  return missing;
}

type Blob = { id: string; size: number };

/** 按对象号读出一批文件的内容，加进 contents。不是 UTF-8 文本时返回 false，不硬比 */
async function readBlobs(
  repo: string,
  blobs: Blob[],
  contents: Map<string, Lines>,
  git: Git,
): Promise<boolean> {
  const { code, stdout } = await git(
    repo,
    ["cat-file", "--batch"],
    `${blobs.map((blob) => blob.id).join("\n")}\n`,
  );
  if (code !== 0) return false;
  // 头一行是「对象号 blob 字节数」。输出按 UTF-8 解码过，长度要按字节算
  const bytes = Buffer.from(stdout, "utf8");
  let offset = 0;
  for (const { id, size } of blobs) {
    const header = `${id} blob ${size}\n`;
    const start = offset + header.length;
    const end = start + size;
    if (bytes.toString("latin1", offset, start) !== header || bytes[end] !== 0x0a) return false;
    const text = bytes.toString("utf8", start, end);
    if (text.includes("\0")) return false;
    contents.set(id, countLines(text));
    offset = end + 1;
  }
  return true;
}

/**
 * 逐行核对一条分支的改动是不是都在目标分支上。合入时解过冲突、或拆开重提过的分支，提交和补丁都对不上，
 * 但改过的每一行通常都能在合入那个提交里找到。挨个比目标分支上可能的版本，取漏得最少的那个。
 * only：只核对这些文件，其余的已知在目标分支上有一模一样的改动。
 */
export async function unmatchedOnTarget(
  repo: string,
  target: { name: string; commit: string },
  tip: string,
  git: Git,
  only?: string[],
): Promise<WorktreeUnmatched | undefined> {
  const run = async (args: string[], input?: string) => {
    const result = await git(repo, args, input);
    return result.code === 0 ? result.stdout : undefined;
  };
  const fork = (await run(["merge-base", tip, target.commit]))?.trim();
  if (!fork) return undefined;
  const changed = await run(["diff", "--numstat", "--no-renames", "-z", fork, tip, "--"]);
  if (changed === undefined) return undefined;
  // 每条是「加几行 减几行 路径」，二进制文件两个数都是 -
  const pathOf = (stat: string) => stat.split("\t").slice(2).join("\t");
  const wanted = only && new Set(only);
  const stats = changed.split("\0").filter((stat) => stat && (!wanted || wanted.has(pathOf(stat))));
  const files = stats.map(pathOf);
  // 要核对的文件最后和分叉时一样：改了又改回去，或者压根没有要看的
  if (wanted && !files.length) return { target: target.name, total: 0, files: [], omitted: 0 };
  const binary = stats.map((stat) => stat.startsWith("-\t"));
  // cat-file 一行一个，带换行的文件名没法问；名字有解不出来的字节时问到的不是它，会当成两边都没有
  if (!files.length || files.length > FILE_LIMIT || files.some((file) => /[\n\uFFFD]/.test(file)))
    return undefined;
  const history = await run([
    "--literal-pathspecs",
    "rev-list",
    "--timestamp",
    "--first-parent",
    `--max-count=${HISTORY_LIMIT}`,
    `${fork}..${target.commit}`,
    "--",
    ...files,
  ]);
  const tipTime = Number(await run(["log", "-1", "--no-show-signature", "--format=%ct", tip]));
  if (history === undefined || !tipTime) return undefined;
  const touched = history
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [time, commit] = line.split(" ");
      return { time: Number(time), commit: commit! };
    });
  const later = touched.filter(({ time }) => time >= tipTime - DATE_SLACK_SECONDS);
  const versions = [...later.slice(-AFTER_TIP).reverse(), ...touched.slice(0, NEWEST)];
  const revisions = [
    fork,
    tip,
    ...new Set([target.commit, ...versions.map(({ commit }) => commit)]),
  ];
  const listed = await run(
    ["cat-file", "--batch-check=%(objecttype) %(objectname) %(objectsize)"],
    `${revisions.flatMap((revision) => files.map((file) => `${revision}:${file}`)).join("\n")}\n`,
  );
  if (listed === undefined) return undefined;
  const blobs = listed
    .trimEnd()
    .split("\n")
    .map((line): Blob | undefined => {
      const match = /^blob ([a-f0-9]+) (\d+)$/.exec(line);
      return match ? { id: match[1]!, size: Number(match[2]) } : undefined;
    });
  if (blobs.length !== revisions.length * files.length) return undefined;
  const blobAt = (revision: number, file: number) => blobs[revision * files.length + file];
  const candidates = revisions.slice(2).map((_, index) => index + 2);
  const contents = new Map<string, Lines>();
  let budget = TOTAL_BYTES;
  /** 读进这几个版本要比的内容，和分支里一模一样的文件不用读。false：额度用完，或有比不了的文件 */
  const load = async (batch: number[]): Promise<boolean> => {
    const wantedBlobs = new Map<string, Blob>();
    for (const candidate of batch)
      for (let file = 0; file < files.length; file++) {
        const now = blobAt(candidate, file);
        const after = blobAt(1, file);
        if (binary[file] || now?.id === after?.id) continue;
        for (const blob of [now, after, blobAt(0, file)])
          if (blob && !contents.has(blob.id)) wantedBlobs.set(blob.id, blob);
      }
    let part: Blob[] = [];
    let bytes = 0;
    for (const blob of wantedBlobs.values()) {
      budget -= blob.size;
      if (blob.size > BATCH_BYTES || budget < 0) return false;
      if (bytes + blob.size > BATCH_BYTES) {
        if (!(await readBlobs(repo, part, contents, git))) return false;
        part = [];
        bytes = 0;
      }
      part.push(blob);
      bytes += blob.size;
    }
    return !part.length || readBlobs(repo, part, contents, git);
  };
  const linesOf = (blob: { id: string } | undefined): Lines =>
    (blob && contents.get(blob.id)) ?? new Map();
  let best: WorktreeUnmatched | undefined;
  for (const [index, candidate] of candidates.entries()) {
    if (
      index % CANDIDATE_BATCH === 0 &&
      !(await load(candidates.slice(index, index + CANDIDATE_BATCH)))
    )
      break;
    const missing: Array<{ path: string; lines: number }> = [];
    let total = 0;
    for (let file = 0; file < files.length; file++) {
      const now = blobAt(candidate, file);
      const after = blobAt(1, file);
      if (now?.id === after?.id) continue;
      // 二进制文件不逐行比，不一样就算一处；一边有、一边没有的至少也算一处，空文件不漏
      const lines = binary[file]
        ? 1
        : Math.max(
            unmatchedLines(linesOf(blobAt(0, file)), linesOf(after), linesOf(now)),
            Boolean(now) === Boolean(after) ? 0 : 1,
          );
      if (!lines) continue;
      missing.push({ path: files[file]!, lines });
      total += lines;
    }
    if (!best || total < best.total) {
      missing.sort((a, b) => b.lines - a.lines || a.path.localeCompare(b.path));
      best = {
        target: target.name,
        total,
        files: missing.slice(0, LISTED_FILES),
        omitted: Math.max(0, missing.length - LISTED_FILES),
      };
      if (!total) break;
    }
    // 大分支要比几十个版本，中间让出主线程，不卡住聊天
    await new Promise((resolve) => setImmediate(resolve));
  }
  return best;
}

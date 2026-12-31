import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userFs, userFsPromises } from "./user-fs.js";
import { withIndexSnapshot } from "./worktree-hidden.js";
import { WorktreeManager, worktreeGit } from "./worktrees.js";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn,
}));

// kill、exit 和 close 由用例分别触发。不启动 Git，也不接触在用的登记或数据库。
class Reader extends EventEmitter {
  pid: number | undefined = 42;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  kill = vi.fn(() => true);
  close(code = 0) {
    this.emit("close", code);
  }
}

const overflow = "x".repeat(16 * 1024 * 1024 + 1);

describe("private index lifetime (#5753)", () => {
  let root: string;
  let directory: string;
  let gitDir: string;
  const fail =
    (code = "EBUSY") =>
    () => {
      throw Object.assign(new Error("busy"), { code });
    };
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-reader-")));
    directory = path.join(root, "checkout");
    gitDir = path.join(root, "registration");
    mkdirSync(directory);
    mkdirSync(gitDir);
    writeFileSync(path.join(gitDir, "index"), "original");
    for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    spawn.mockReset();
    rmSync(root, { recursive: true, force: true });
  });

  async function begin(failure?: "throw" | "no pid" | "ready" | Promise<never>) {
    const status = new Reader();
    const files = new Reader();
    const confirm = vi.fn();
    const started = vi.fn();
    const remove = vi.fn();
    let file = "";
    let launched!: () => void;
    const reading = new Promise<void>((resolve) => {
      launched = resolve;
    });
    spawn.mockImplementation((_cmd, args: string[], { env }) => {
      if (!env.GIT_INDEX_FILE) {
        const child = new Reader();
        if (args.includes("remove")) remove(existsSync(path.dirname(file)));
        queueMicrotask(() => child.close());
        return child;
      }
      file = env.GIT_INDEX_FILE;
      if (args.includes("status")) {
        if (failure === "throw") throw new Error("launch failed");
        if (failure === "no pid") {
          status.pid = undefined;
          queueMicrotask(() => status.emit("error", new Error("launch failed")));
        }
        return status;
      }
      launched();
      return files;
    });
    const manager: WorktreeManager = Object.create(WorktreeManager.prototype);
    const changes = await manager["changes"](directory);
    changes.removeIgnored = vi.fn(async () => {});
    const registration = {
      gitDir,
      commonDir: root,
      key: "",
      linked: () => true,
      current: () => true,
    };
    const result = manager["removeCheckout"](
      { repo: root, registration },
      directory,
      changes,
      undefined,
      async () => {
        if (failure === "ready") throw new Error("check failed");
        if (failure instanceof Promise) return failure;
        return confirm;
      },
      started,
      () => true,
    ).catch((error: unknown) => error);
    await reading;
    const dir = path.dirname(file);
    const stopped = () => {
      expect(confirm).not.toHaveBeenCalled();
      expect(started).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(readFileSync(path.join(gitDir, "index"), "utf8")).toBe("original");
    };
    return { status, files, file, dir, result, stopped, remove };
  }

  it.each(["status", "files"] as const)(
    "disposes after both close and before removal (%s first)",
    async (first) => {
      const run = await begin();
      const cleanup = vi.spyOn(userFs, "unlinkSync");
      run[first].close();
      await new Promise((resolve) => setImmediate(resolve));
      expect(cleanup).not.toHaveBeenCalled();
      expect(readFileSync(run.file, "utf8")).toBe("original");
      run[first === "status" ? "files" : "status"].close();
      expect(await run.result).toBeUndefined();
      expect(run.remove).toHaveBeenCalledWith(false);
    },
  );

  it.each(["throw", "no pid"] as const)(
    "does not wait for close on launch failure (%s)",
    async (failure) => {
      const run = await begin(failure);
      run.files.close();
      expect(await run.result).toMatchObject({
        code: "WORKTREE_GIT_FAILED",
        message: expect.stringContaining("launch failed"),
      });
      expect(existsSync(run.dir)).toBe(false);
      run.stopped();
    },
  );

  it.each(["timeout", "stdout", "stderr"] as const)(
    "returns the limit error before late close (%s)",
    async (cause) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const run = await begin();
      const cleanup = vi.spyOn(userFs, "unlinkSync");
      run.files.close();
      if (cause === "timeout") await vi.advanceTimersByTimeAsync(20_000);
      else run.status[cause].emit("data", overflow);
      vi.useRealTimers();
      expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
      expect(run.status.kill).toHaveBeenCalledWith("SIGKILL");
      run.status.emit("exit", null, "SIGKILL");
      await new Promise((resolve) => setImmediate(resolve));
      expect(cleanup).not.toHaveBeenCalled();
      expect(existsSync(run.file)).toBe(true);
      run.status.close();
      await vi.waitFor(() => expect(existsSync(run.dir)).toBe(false));
      run.stopped();
    },
  );

  it("waits for both late closes, including an error after launch", async () => {
    const run = await begin();
    run.files.stdout.emit("data", overflow);
    run.status.emit("error", new Error("still running"));
    expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
    run.status.close();
    await new Promise((resolve) => setImmediate(resolve));
    expect(existsSync(run.file)).toBe(true);
    run.files.close();
    await vi.waitFor(() => expect(existsSync(run.dir)).toBe(false));
    run.stopped();
  });

  it("lets a second snapshot finish while a failed reader still holds the first", async () => {
    const first = await begin();
    first.status.stdout.emit("data", overflow);
    first.files.close();
    expect(await first.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
    const second = await begin();
    second.files.close();
    second.status.close();
    expect(await second.result).toBeUndefined();
    expect(existsSync(second.dir)).toBe(false);
    expect(existsSync(first.file)).toBe(true);
    first.status.close();
    await vi.waitFor(() => expect(existsSync(first.dir)).toBe(false));
    first.stopped();
  });

  it("preserves the first limit error even if readiness fails while the other read is pending", async () => {
    let fail!: () => void;
    const run = await begin(
      new Promise<never>((_, reject) => {
        fail = () => reject(new Error("late failure"));
      }),
    );
    run.status.stdout.emit("data", overflow);
    await new Promise((resolve) => setImmediate(resolve));
    fail();
    run.status.close();
    run.files.close();
    expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
    expect(existsSync(run.dir)).toBe(false);
    run.stopped();
  });

  it("keeps the snapshot for a later hash-object even after status fails", async () => {
    writeFileSync(path.join(directory, "tracked"), "data");
    const run = await begin();
    const stage = new Reader();
    const hash = new Reader();
    spawn.mockReturnValueOnce(stage).mockReturnValueOnce(hash);
    run.status.stderr.emit("data", "status failed");
    run.status.close(1);
    run.files.stdout.emit("data", "h tracked\0");
    run.files.close();
    await vi.waitFor(() => expect(stage.stdin.writableEnded).toBe(true));
    stage.stdout.emit("data", "100644 object 0\ttracked\0");
    stage.close();
    await vi.waitFor(() => expect(hash.stdin.writableEnded).toBe(true));
    expect(
      spawn.mock.calls
        .slice(-2)
        .map(([, args, options]) => [args.slice(-3), options.env.GIT_INDEX_FILE]),
    ).toEqual([
      [["ls-files", "-s", "-z"], run.file],
      [["hash-object", "--", "tracked"], run.file],
    ]);
    hash.stdout.emit("data", overflow);
    expect(await run.result).toMatchObject({ message: expect.stringContaining("status failed") });
    expect(existsSync(run.file)).toBe(true);
    hash.close();
    await vi.waitFor(() => expect(existsSync(run.dir)).toBe(false));
    run.stopped();
  });

  it.each(["unlinkSync", "rmdirSync"] as const)(
    "retries %s only after the timed-out reader closes",
    async (method) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const run = await begin();
      const cleanup = vi.spyOn(userFs, method).mockImplementationOnce(fail());
      run.status.close();
      await vi.advanceTimersByTimeAsync(20_000);
      vi.useRealTimers();
      expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
      expect(cleanup).not.toHaveBeenCalled();
      run.files.close();
      await vi.waitFor(() => expect(existsSync(run.dir)).toBe(false));
      expect(cleanup).toHaveBeenCalledTimes(2);
      run.stopped();
    },
  );

  it("keeps the original limit and waits for close even if kill throws", async () => {
    const run = await begin();
    run.files.close();
    run.status.kill.mockImplementation(() => {
      throw new Error("kill failed");
    });
    run.status.stdout.emit("data", overflow);
    expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
    expect(existsSync(run.file)).toBe(true);
    run.status.close();
    await vi.waitFor(() => expect(existsSync(run.dir)).toBe(false));
    run.stopped();
  });

  it.each([
    ["unlinkSync", "EBUSY"],
    ["unlinkSync", "EPERM"],
    ["rmdirSync", "EBUSY"],
    ["rmdirSync", "EACCES"],
    ["rmdirSync", "ENOTEMPTY"],
  ] as const)("retries temporary contention at %s (%s) before continuing", async (method, code) => {
    const run = await begin();
    const cleanup = vi.spyOn(userFs, method).mockImplementationOnce(fail(code));
    run.status.close();
    run.files.close();
    expect(await run.result).toBeUndefined();
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(run.remove).toHaveBeenCalledWith(false);
  });

  it.each(["unlinkSync", "rmdirSync"] as const)(
    "rechecks identity after contention before trying %s again",
    async (method) => {
      const run = await begin();
      const cleanup = vi.spyOn(userFs, method).mockImplementationOnce(() => {
        queueMicrotask(() => {
          // 换成同名的文件或空目录，漏掉身份核对的话下一次就会误删。
          if (method === "unlinkSync") replaceIndex(run.file, "file");
          else {
            renameSync(run.dir, path.join(root, "moved"));
            mkdirSync(run.dir);
          }
        });
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      });
      run.status.close();
      run.files.close();
      expect(await run.result).toMatchObject({
        code: "WORKTREE_GIT_FAILED",
        message: expect.stringContaining("path changed"),
      });
      expect(cleanup).toHaveBeenCalledOnce();
      expect(existsSync(run.dir)).toBe(true);
      if (method === "unlinkSync") expect(readFileSync(run.file, "utf8")).toBe("unrelated");
      run.stopped();
    },
  );

  it.each(["unlinkSync", "rmdirSync"] as const)(
    "bounds retries at %s and refuses to continue on persistent contention",
    async (method) => {
      const run = await begin();
      const cleanup = vi.spyOn(userFs, method).mockImplementation(fail());
      run.status.close();
      run.files.close();
      expect(await run.result).toMatchObject({
        code: "WORKTREE_GIT_FAILED",
        message: expect.stringContaining("busy"),
      });
      expect(cleanup).toHaveBeenCalledTimes(4);
      run.stopped();
    },
  );

  it.each(["unlinkSync", "rmdirSync"] as const)(
    "keeps the first error when %s keeps failing after close",
    async (method) => {
      const run = await begin();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const cleanup = vi.spyOn(userFs, method).mockImplementation(fail());
      run.files.stderr.emit("data", overflow);
      run.files.close();
      run.status.close();
      expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
      expect(cleanup).toHaveBeenCalledTimes(4);
      expect(warn).toHaveBeenCalledOnce();
      run.stopped();
    },
  );

  it("reports background failure without masking an earlier readiness error", async () => {
    const run = await begin("ready");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const cleanup = vi.spyOn(userFs, "unlinkSync").mockImplementation(fail());
    run.files.stdout.emit("data", overflow);
    run.status.close();
    expect(await run.result).toMatchObject({ message: expect.stringContaining("check failed") });
    expect(cleanup).not.toHaveBeenCalled();
    run.files.close();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(cleanup).toHaveBeenCalledTimes(4);
    run.stopped();
  });

  it.each(["directory", "file"])(
    "leaves a replacement %s alone after a delayed close",
    async (what) => {
      const run = await begin();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      run.files.close();
      run.status.stdout.emit("data", overflow);
      expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
      renameSync(what === "directory" ? run.dir : run.file, path.join(root, "moved"));
      if (what === "directory") mkdirSync(run.dir);
      writeFileSync(run.file, "unrelated");
      run.status.close();
      await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
      expect(readFileSync(run.file, "utf8")).toBe("unrelated");
      run.stopped();
    },
  );

  // 让同进程的另一个任务在回收途中写入同名文件。原件若已经删完，就在原处重新创建。
  const replacements = ["file", "directory", "symlink"] as const;
  function replaceIndex(file: string, kind: (typeof replacements)[number]) {
    const dir = path.dirname(file);
    const entry = kind === "file" ? file : dir;
    if (existsSync(entry)) renameSync(entry, path.join(root, "moved"));
    if (kind === "symlink") {
      const other = path.join(root, "other");
      mkdirSync(other);
      symlinkSync(other, dir, "junction");
    } else mkdirSync(dir, { recursive: true });
    writeFileSync(file, "unrelated", { flag: "wx" });
  }

  it.each(replacements.flatMap((kind) => [4, 8, 32].map((ticks) => [kind, ticks] as const)))(
    "preserves a new index after %s substitution at microtask %i (#5770)",
    async (kind, ticks) => {
      // 直接走文件系统，既不拦截身份核对，也不替换删除函数。
      let change!: Promise<{ file: string; during: boolean }>;
      const result = await withIndexSnapshot(gitDir, async (file) => {
        change = (async () => {
          for (let i = 0; i < ticks; i++) await Promise.resolve();
          const during = existsSync(path.dirname(file));
          replaceIndex(file, kind);
          return { file, during };
        })();
      }).then(
        () => true,
        () => false,
      );
      const { file, during } = await change;
      expect(readFileSync(file, "utf8")).toBe("unrelated");
      // 如果新目录项出现得早，回收必须停；已完整回收后创建的同名路径不影响结果。
      expect(result).toBe(!during);
    },
  );

  it.each(
    replacements.flatMap((kind) => ["normal", "late close"].map((state) => [kind, state] as const)),
  )(
    "protects a %s swapped immediately after the identity check (%s, #5770)",
    async (kind, state) => {
      const run = await begin();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      run.files.close();
      if (state === "late close") {
        run.status.stdout.emit("data", overflow);
        expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
      }
      // 快照身份刚查完就排入微任务。此时副本应已同步移除，目录仍需复核后才可删。
      const lstat = userFs.lstatSync;
      let change: Promise<boolean> | undefined;
      vi.spyOn(userFs, "lstatSync").mockImplementation((file, options) => {
        const info = lstat(file, options);
        if (file === run.file)
          change ??= Promise.resolve().then(() => {
            const unlinked = !existsSync(run.file);
            replaceIndex(run.file, kind);
            return unlinked;
          });
        return info;
      });
      run.status.close();
      if (state === "late close") await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
      else expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_FAILED" });
      expect(await change).toBe(true);
      expect(readFileSync(run.file, "utf8")).toBe("unrelated");
      run.stopped();
    },
  );

  it("uses the created handle to reject a substitution before reading the snapshot", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const read = vi.fn(async () => {});
    const open = userFsPromises.open;
    let changed = "";
    const replace = (file: string) => {
      changed = file;
      renameSync(changed, path.join(root, "moved"));
      writeFileSync(changed, "unrelated");
    };
    vi.spyOn(userFsPromises, "open").mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      if (flags === "wx") replace(String(file));
      return handle;
    });
    // 同样覆盖直接按路径写副本时，在写完和读之前被替换的情况。
    const write = userFsPromises.writeFile;
    vi.spyOn(userFsPromises, "writeFile").mockImplementation(async (file, data, options) => {
      await write(file, data, options);
      if (typeof file === "string") replace(file);
    });
    await expect(withIndexSnapshot(gitDir, read)).rejects.toThrow("path changed");
    expect(read).not.toHaveBeenCalled();
    expect(readFileSync(changed, "utf8")).toBe("unrelated");
  });

  it("does not retry an unrelated I/O error", async () => {
    const run = await begin();
    const cleanup = vi.spyOn(userFs, "unlinkSync").mockImplementation(fail("EIO"));
    run.status.close();
    run.files.close();
    expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_FAILED" });
    expect(cleanup).toHaveBeenCalledOnce();
    run.stopped();
  });

  it("never recursively removes an extra file in the snapshot directory", async () => {
    const run = await begin();
    const other = path.join(run.dir, "other");
    writeFileSync(other, "unrelated");
    run.status.close();
    run.files.close();
    expect(await run.result).toMatchObject({ code: "WORKTREE_GIT_FAILED" });
    expect(readFileSync(other, "utf8")).toBe("unrelated");
    run.stopped();
  });

  it("supports a checkout with no index", async () => {
    rmSync(path.join(gitDir, "index"));
    const run = await begin();
    expect(existsSync(run.file)).toBe(false);
    run.status.close();
    run.files.close();
    expect(await run.result).toBeUndefined();
    expect(run.remove).toHaveBeenCalledWith(false);
  });

  it("keeps the normal Git timeout independent of snapshot disposal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const child = new Reader();
    spawn.mockReturnValue(child);
    const result = worktreeGit(directory, ["status"]).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(child.kill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toMatchObject({ code: "WORKTREE_GIT_LIMIT" });
    child.close();
  });
});

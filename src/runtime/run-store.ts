import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { RunFileLock, type RunFileLockHooks } from "./run-lock.ts";

const isErrno = (e: unknown, code: string): e is NodeJS.ErrnoException =>
  e instanceof Error && "code" in e && (e as NodeJS.ErrnoException).code === code;

export type RunStoreConfig<TRun extends { runId: string; revision: number }> = {
  runIdPattern: RegExp;
  assertValidRun: (run: unknown) => asserts run is TRun;
  hooks?: RunFileLockHooks;
  error: {
    invalidRunId: (runId: string) => Error; notFound: (runId: string) => Error; invalidJson: (runId: string) => Error;
    idMismatch: () => Error; lock: (message: string) => Error; wrapReadError?: (error: unknown) => Error;
  };
  write: { encoding?: "utf8"; unlinkCleanup: "ignore-all" | "ignore-enoent" };
};

export class RunStore<TRun extends { runId: string; revision: number }> {
  readonly projectRoot: string;
  private readonly config: RunStoreConfig<TRun>;
  readonly lock: RunFileLock;

  constructor(projectRoot: string, config: RunStoreConfig<TRun>) {
    this.projectRoot = projectRoot;
    this.config = config;
    this.lock = new RunFileLock({
      lockPath: (runId) => `${this.runPath(runId).slice(0, -5)}.lock`,
      error: config.error.lock,
      ...(config.hooks ? { hooks: config.hooks } : {}),
    });
  }

  runPath(runId: string): string {
    if (!this.config.runIdPattern.test(runId)) throw this.config.error.invalidRunId(runId);
    return path.join(this.projectRoot, ".skillranger", "runs", `${runId}.json`);
  }

  async readUnlocked(runId: string): Promise<TRun> {
    let source: string, parsed: unknown;
    try { source = await readFile(this.runPath(runId), "utf8"); }
    catch (e) {
      if (isErrno(e, "ENOENT")) throw this.config.error.notFound(runId);
      if (this.config.error.wrapReadError) throw this.config.error.wrapReadError(e);
      throw e;
    }
    try { parsed = JSON.parse(source); }
    catch (e) { if (e instanceof SyntaxError || this.config.error.wrapReadError) throw this.config.error.invalidJson(runId); throw e; }
    this.config.assertValidRun(parsed);
    if (parsed.runId !== runId) throw this.config.error.idMismatch();
    return parsed;
  }

  async writeUnlocked(run: TRun): Promise<string> {
    this.config.assertValidRun(run);
    const target = this.runPath(run.runId), tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await mkdir(path.dirname(target), { recursive: true });
    try {
      await writeFile(tmp, `${JSON.stringify(run, null, 2)}\n`, this.config.write.encoding ? { encoding: this.config.write.encoding, flag: "wx" } : { flag: "wx" });
      await rename(tmp, target);
      return target;
    } finally {
      await unlink(tmp).catch((e: unknown) => { if (this.config.write.unlinkCleanup === "ignore-enoent" && !isErrno(e, "ENOENT")) throw e; });
    }
  }

  read = (runId: string) => this.readUnlocked(runId);

  private async withLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const lock = await this.lock.acquire(runId);
    try { return await fn(); } finally { await this.lock.release(lock); }
  }

  create(run: TRun, hooks: { beforeLock?: (run: TRun) => void; alreadyExists: (runId: string) => Error }): Promise<TRun> {
    hooks.beforeLock?.(run);
    return this.withLock(run.runId, async () => {
      try { await stat(this.runPath(run.runId)); throw hooks.alreadyExists(run.runId); }
      catch (e) { if (!isErrno(e, "ENOENT")) throw e; }
      await this.writeUnlocked(run);
      return run;
    });
  }

  replace(runId: string, run: TRun, hooks: { idMismatch: () => Error; notAdvanced: () => Error }): Promise<TRun> {
    if (run.runId !== runId) throw hooks.idMismatch();
    return this.withLock(runId, async () => {
      if (run.revision <= (await this.readUnlocked(runId)).revision) throw hooks.notAdvanced();
      await this.writeUnlocked(run);
      return run;
    });
  }

  update(runId: string, apply: (run: TRun) => TRun | Promise<TRun>, hooks: { prepareNext: (cur: TRun, applied: TRun) => TRun }): Promise<TRun> {
    return this.withLock(runId, async () => {
      const current = await this.readUnlocked(runId);
      const next = hooks.prepareNext(current, await apply(structuredClone(current)));
      await this.writeUnlocked(next);
      return next;
    });
  }
}

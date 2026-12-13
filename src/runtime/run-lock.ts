import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const lockTimeoutMs = 5_000;
export const staleLockMs = 30_000;
export const unknownOwnerMaxAgeMs = 300_000;
const emptyGuardStaleMs = 250;

const isErrno = (e: unknown, code: string): e is NodeJS.ErrnoException => e instanceof Error && "code" in e && e.code === code;
const ignoreCodes = (...codes: string[]) => (e: unknown) => { if (!codes.some((c) => isErrno(e, c))) throw e; };
const safeUnlink = (p: string) => unlink(p).catch(ignoreCodes("ENOENT"));
const safeRmdir = (p: string, ...extra: string[]) => rmdir(p).catch(ignoreCodes("ENOENT", ...extra));

export type OwnedRunLock = { path: string; token: string };
type LockGuard = { path: string; entryPath: string };
export type ProcessIdentity = { scheme: "linux-proc-start-ticks"; value: string };
export type ProcessIdentityState = { status: "dead" } | { status: "known"; identity: ProcessIdentity } | { status: "unknown" };
export type ProcessIdentityProvider = { lookup(pid: number): Promise<ProcessIdentityState> };
type LockOwnerMetadata = { token: string; pid: number; version?: undefined } | { version: 2; token: string; pid: number; createdAt: string; identity?: ProcessIdentity };
export type RunFileLockHooks = {
  beforeGuardPublish?: (input: { guardPath: string; candidatePath: string; token: string }) => void | Promise<void>;
  guardEntered?: () => void | Promise<void>;
  guardExited?: () => void | Promise<void>;
};

const defaultIdentityProvider: ProcessIdentityProvider = {
  async lookup(pid) {
    try { process.kill(pid, 0); } catch (e) { return isErrno(e, "ESRCH") ? { status: "dead" } : { status: "unknown" }; }
    if (process.platform !== "linux") return { status: "unknown" };
    try {
      const src = await readFile(`/proc/${pid}/stat`, "utf8"), end = src.lastIndexOf(")");
      const ticks = end >= 0 ? src.slice(end + 1).trim().split(/\s+/)[19] : undefined;
      return ticks && /^\d+$/.test(ticks) ? { status: "known", identity: { scheme: "linux-proc-start-ticks", value: ticks } } : { status: "unknown" };
    } catch { return { status: "unknown" }; }
  },
};

export class RunFileLock {
  private readonly input: {
    lockPath: (runId: string) => string; error: (message: string) => Error; hooks?: RunFileLockHooks;
    identityProvider: ProcessIdentityProvider; lockTimeoutMs: number; staleLockMs: number; unknownOwnerMaxAgeMs: number;
  };
  private readonly ownErrors = new WeakSet<Error>();

  constructor(input: {
    lockPath: (runId: string) => string; error: (message: string) => Error; hooks?: RunFileLockHooks;
    identityProvider?: ProcessIdentityProvider; lockTimeoutMs?: number; staleLockMs?: number; unknownOwnerMaxAgeMs?: number;
  }) {
    this.input = {
      ...input,
      identityProvider: input.identityProvider ?? defaultIdentityProvider,
      lockTimeoutMs: input.lockTimeoutMs ?? lockTimeoutMs,
      staleLockMs: input.staleLockMs ?? staleLockMs,
      unknownOwnerMaxAgeMs: input.unknownOwnerMaxAgeMs ?? unknownOwnerMaxAgeMs,
    };
  }

  private error(message: string): Error { const err = this.input.error(message); this.ownErrors.add(err); return err; }
  private lookupIdentity = (pid: number) => this.input.identityProvider.lookup(pid).catch((): ProcessIdentityState => ({ status: "unknown" }));
  private wrapError(action: string, e: unknown): never {
    if (e instanceof Error && this.ownErrors.has(e)) throw e;
    throw this.error(`Could not ${action} run lock: ${(e as Error).message}`);
  }

  private async createOwnerMetadata(token: string) {
    const state = await this.lookupIdentity(process.pid);
    return { version: 2 as const, token, pid: process.pid, createdAt: new Date().toISOString(), ...(state.status === "known" ? { identity: state.identity } : {}) };
  }

  private parseOwnerMetadata(source: string, expectedToken?: string): LockOwnerMetadata | undefined {
    try {
      const r = JSON.parse(source) as Record<string, unknown> | null;
      if (typeof r !== "object" || r === null || typeof r.token !== "string" || (expectedToken !== undefined && r.token !== expectedToken) || !Number.isInteger(r.pid) || (r.pid as number) <= 0) return undefined;
      if (r.version === undefined) return { token: r.token, pid: r.pid as number };
      if (r.version !== 2 || typeof r.createdAt !== "string" || !r.createdAt.trim()) return undefined;
      if (r.identity !== undefined) {
        const id = r.identity as Record<string, unknown> | null;
        if (typeof id !== "object" || id === null || id.scheme !== "linux-proc-start-ticks" || typeof id.value !== "string" || !id.value.trim()) return undefined;
      }
      return r as LockOwnerMetadata;
    } catch { return undefined; }
  }

  private async retainOwner(owner: LockOwnerMetadata | undefined, age: number): Promise<boolean> {
    if (age <= this.input.staleLockMs) return true;
    if (owner?.version !== 2 || !owner.identity) return age <= this.input.unknownOwnerMaxAgeMs;
    const state = await this.lookupIdentity(owner.pid);
    if (state.status === "dead") return false;
    return state.status === "unknown" ? age <= this.input.unknownOwnerMaxAgeMs : owner.identity.scheme === state.identity.scheme && owner.identity.value === state.identity.value;
  }

  private async reclaimGuardIfAbandoned(guardPath: string): Promise<void> {
    let guardStat, entries: string[];
    try { [guardStat, entries] = await Promise.all([stat(guardPath), readdir(guardPath)]); }
    catch (e) { if (isErrno(e, "ENOENT")) return; throw e; }
    const age = Date.now() - guardStat.mtimeMs;
    if (entries.length === 0) { if (age <= emptyGuardStaleMs) return; }
    else {
      const retained = await Promise.all(entries.map(async (entry) => {
        try { return this.retainOwner(this.parseOwnerMetadata(await readFile(path.join(guardPath, entry), "utf8"), entry), age); }
        catch (e) { if (isErrno(e, "ENOENT")) return false; throw e; }
      }));
      if (retained.some(Boolean)) return;
    }
    for (const entry of entries) await safeUnlink(path.join(guardPath, entry));
    await safeRmdir(guardPath, "ENOTEMPTY");
  }

  private async publishGuardCandidate(candidatePath: string, guardPath: string): Promise<boolean> {
    try { await rename(candidatePath, guardPath); return true; }
    catch (e) {
      if (isErrno(e, "EEXIST") || isErrno(e, "ENOTEMPTY")) { await this.reclaimGuardIfAbandoned(guardPath); return false; }
      if (isErrno(e, "EPERM") && process.platform === "win32") {
        let gStat;
        try { gStat = await stat(guardPath); } catch (se) { if (!isErrno(se, "ENOENT")) throw e; }
        if (gStat?.isDirectory()) { await this.reclaimGuardIfAbandoned(guardPath); return false; }
        if (gStat === undefined) {
          try { await rename(candidatePath, guardPath); return true; }
          catch (re) {
            if (isErrno(re, "EEXIST") || isErrno(re, "ENOTEMPTY") || (isErrno(re, "EPERM") && (await stat(guardPath).catch(() => undefined))?.isDirectory())) {
              await this.reclaimGuardIfAbandoned(guardPath); return false;
            }
            throw re;
          }
        }
      }
      throw e;
    }
  }

  private async acquireGuard(lockPath: string, startedAt?: number): Promise<LockGuard> {
    const guardPath = `${lockPath}.guard`;
    while (true) {
      const token = randomUUID(), candidatePath = `${guardPath}.${token}.pending`, entryPath = path.join(candidatePath, token);
      try {
        await mkdir(candidatePath);
        try {
          await this.input.hooks?.beforeGuardPublish?.({ guardPath, candidatePath, token });
          await writeFile(entryPath, JSON.stringify(await this.createOwnerMetadata(token)), { encoding: "utf8", flag: "wx" });
          const candId = await stat(candidatePath);
          if (await this.publishGuardCandidate(candidatePath, guardPath)) {
            const pubId = await stat(guardPath).catch((e: unknown) => { if (isErrno(e, "ENOENT")) return undefined; throw e; });
            if (pubId && pubId.dev === candId.dev && pubId.ino === candId.ino) return { path: guardPath, entryPath: path.join(guardPath, token) };
            await safeUnlink(path.join(guardPath, token));
            await safeRmdir(guardPath, "ENOTEMPTY");
          }
        } finally { await safeUnlink(entryPath); await safeRmdir(candidatePath); }
      } catch (e) { if (isErrno(e, "EEXIST")) continue; throw e; }
      if (startedAt !== undefined && Date.now() - startedAt >= this.input.lockTimeoutMs) throw this.error("Timed out waiting for run lock");
      await delay(25);
    }
  }

  private async withLockGuard<T>(lockPath: string, startedAt: number | undefined, apply: () => Promise<T>): Promise<T> {
    const guard = await this.acquireGuard(lockPath, startedAt);
    try {
      await this.input.hooks?.guardEntered?.();
      try { return await apply(); } finally { await this.input.hooks?.guardExited?.(); }
    } finally { await safeUnlink(guard.entryPath); await safeRmdir(guard.path, "ENOTEMPTY"); }
  }

  private async createLockWhileGuarded(lockPath: string, token: string): Promise<OwnedRunLock | undefined> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let handle;
      try { handle = await open(lockPath, "wx"); }
      catch (e) {
        if (!isErrno(e, "EEXIST")) throw e;
        try {
          const [lStat, src] = await Promise.all([stat(lockPath), readFile(lockPath, "utf8")]);
          if (await this.retainOwner(this.parseOwnerMetadata(src), Date.now() - lStat.mtimeMs)) return undefined;
          await unlink(lockPath); continue;
        } catch (se) { if (isErrno(se, "ENOENT")) continue; throw se; }
      }
      try {
        await handle.writeFile(JSON.stringify(await this.createOwnerMetadata(token)), "utf8");
        await handle.close();
        return { path: lockPath, token };
      } catch (e) { await handle.close().catch(() => undefined); await safeUnlink(lockPath); throw e; }
    }
    return undefined;
  }

  async acquire(runId: string): Promise<OwnedRunLock> {
    const lockPath = this.input.lockPath(runId);
    await mkdir(path.dirname(lockPath), { recursive: true });
    const startedAt = Date.now();
    while (true) {
      try {
        const lock = await this.withLockGuard(lockPath, startedAt, () => this.createLockWhileGuarded(lockPath, randomUUID()));
        if (lock) return lock;
      } catch (e) { this.wrapError("acquire", e); }
      if (Date.now() - startedAt >= this.input.lockTimeoutMs) throw this.error("Timed out waiting for run lock");
      await delay(25);
    }
  }

  async release(lock: OwnedRunLock): Promise<void> {
    try {
      await this.withLockGuard(lock.path, undefined, async () => {
        try {
          const src = await readFile(lock.path, "utf8");
          if ((this.parseOwnerMetadata(src)?.token ?? src) === lock.token) await unlink(lock.path);
        } catch (e) { if (!isErrno(e, "ENOENT")) throw e; }
      });
    } catch (e) { this.wrapError("release", e); }
  }
}

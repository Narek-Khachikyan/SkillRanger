import { randomUUID } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { RunFileLock, type RunFileLockHooks } from "../runtime/run-lock.ts";
import type { AuditFinding, AuditReport, InstalledSkill, InstallScope, Lockfile, RegistrySkill, RiskLevel } from "../types.ts";

export const lockfilePath = (projectRoot: string) => path.join(projectRoot, "skillranger.lock.json");

const riskLevels = new Set<RiskLevel>(["low", "medium", "high", "block"]);
const lockfileIdPattern = /^[a-z0-9][a-z0-9._-]*$/;
const checksumPattern = /^sha256:[a-f0-9]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isMissingFileError = (e: unknown) => isRecord(e) && e.code === "ENOENT";

export type LockfileTransactionHooks = RunFileLockHooks & {
  afterTransactionLockAcquired?: () => void | Promise<void>;
  beforeCommit?: (input: { destination: string; temporaryPath: string }) => void | Promise<void>;
};

function invalid(filePath: string, msg: string): never { throw new Error(`Invalid lockfile at ${filePath}: ${msg}`); }
const reqStr = (obj: Record<string, unknown>, key: string, fp: string, at: string) => {
  if (typeof obj[key] !== "string" || obj[key].trim() === "") invalid(fp, `${at}.${key} must be a non-empty string.`);
  return obj[key] as string;
};
const reqRisk = (v: unknown, fp: string, at: string) => {
  if (typeof v !== "string" || !riskLevels.has(v as RiskLevel)) invalid(fp, `${at} must be one of low, medium, high, block.`);
};

const assertValidLockfile = (input: unknown, fp: string): Lockfile => {
  if (!isRecord(input)) invalid(fp, "expected JSON object.");
  if (input.schemaVersion !== "1.0") throw new Error(`Unsupported lockfile schema at ${fp}: expected 1.0, received ${String(input.schemaVersion)}.`);
  if (!Array.isArray(input.installed)) invalid(fp, "expected installed array.");

  const keys = new Set<string>();
  for (const [i, entry] of input.installed.entries()) {
    const at = `installed[${i}]`;
    if (!isRecord(entry)) invalid(fp, `${at} must be an object.`);
    for (const k of ["skillId", "version", "checksum", "targetAgent", "scope", "installedPath"] as const) reqStr(entry, k, fp, at);
    if (entry.scope !== "repo" && entry.scope !== "user") invalid(fp, `${at}.scope must be repo or user.`);
    const skillId = entry.skillId as string;
    const targetAgent = entry.targetAgent as string;
    const installedPath = entry.installedPath as string;
    if (!lockfileIdPattern.test(skillId) || skillId.includes("..")) invalid(fp, `${at}.skillId must be a safe skill id.`);
    if (!lockfileIdPattern.test(targetAgent) || targetAgent.includes("..")) invalid(fp, `${at}.targetAgent must be a safe agent id.`);
    if (!checksumPattern.test(entry.checksum as string)) invalid(fp, `${at}.checksum must be a sha256 checksum.`);

    const norm = installedPath.replace(/\\/g, "/");
    if (entry.scope === "user") {
      if (norm.split("/").includes("..")) invalid(fp, `${at}.installedPath for user scope must not contain path traversal.`);
    } else if (path.isAbsolute(installedPath) || norm.startsWith("~") || norm.split("/").includes("..")) {
      invalid(fp, `${at}.installedPath must be a relative path without traversal.`);
    }

    const key = `${skillId}\0${targetAgent}\0${entry.scope}`;
    if (keys.has(key)) invalid(fp, `duplicate installed entry for ${skillId}/${targetAgent}/${entry.scope}.`);
    keys.add(key);

    if (!isRecord(entry.source)) invalid(fp, `${at}.source must be an object.`);
    for (const k of ["type", "registry", "path"] as const) reqStr(entry.source, k, fp, `${at}.source`);
    const srcPath = entry.source.path as string;
    if (path.isAbsolute(srcPath) || srcPath.replace(/\\/g, "/").split("/").includes("..")) {
      invalid(fp, `${at}.source.path must be a relative path without traversal.`);
    }

    if (!isRecord(entry.audit)) invalid(fp, `${at}.audit must be an object.`);
    reqRisk(entry.audit.riskLevel, fp, `${at}.audit.riskLevel`);
    const score = entry.audit.securityScore;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 1) {
      invalid(fp, `${at}.audit.securityScore must be a number from 0 to 1.`);
    }
    if (!Array.isArray(entry.audit.findings)) invalid(fp, `${at}.audit.findings must be an array.`);
    for (const [fi, f] of entry.audit.findings.entries()) {
      const fat = `${at}.audit.findings[${fi}]`;
      if (!isRecord(f)) invalid(fp, `${fat} must be an object.`);
      reqRisk(f.severity, fp, `${fat}.severity`);
      reqStr(f, "code", fp, fat);
      reqStr(f, "message", fp, fat);
      if (f.path !== undefined && typeof f.path !== "string") invalid(fp, `${fat}.path must be a string when present.`);
    }
  }
  return input as Lockfile;
};

export const readLockfile = async (projectRoot: string): Promise<Lockfile> => {
  const fp = lockfilePath(projectRoot);
  let content: string;
  try { content = await readFile(fp, "utf8"); } catch (e) {
    if (isMissingFileError(e)) return { schemaVersion: "1.0", installed: [] };
    throw e;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(content); } catch (e) {
    if (e instanceof SyntaxError) throw new Error(`Invalid lockfile at ${fp}: file contains malformed JSON.\nRestore it from version control or remove it and reinstall the affected skills.`);
    throw e;
  }
  return assertValidLockfile(parsed, fp);
};

const withLockfileTransaction = async <T>(
  projectRoot: string,
  apply: (resolvedProjectRoot: string) => Promise<T>,
  hooks: LockfileTransactionHooks = {},
): Promise<T> => {
  const root = path.resolve(projectRoot);
  const dest = lockfilePath(root);
  const lock = new RunFileLock({
    lockPath: () => `${dest}.update.lock`,
    error: (msg) => new Error(`Could not update lockfile at ${dest}: ${msg}`),
    hooks,
  });
  const owned = await lock.acquire("lockfile-update");
  try {
    await hooks.afterTransactionLockAcquired?.();
    return await apply(root);
  } finally {
    await lock.release(owned);
  }
};

const atomicallyWriteLockfile = async (projectRoot: string, lockfile: Lockfile, hooks: LockfileTransactionHooks): Promise<void> => {
  const destination = lockfilePath(projectRoot);
  const validated = assertValidLockfile(lockfile, destination);
  const temporaryPath = `${destination}.${process.pid}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporaryPath, "wx");
    await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, "utf8");
    await handle.close();
    handle = undefined;
    await hooks.beforeCommit?.({ destination, temporaryPath });
    await rename(temporaryPath, destination);
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch((e: unknown) => { if (!isMissingFileError(e)) throw e; });
  }
};

export const writeLockfile = async (projectRoot: string, lockfile: Lockfile, hooks: LockfileTransactionHooks = {}): Promise<void> => {
  await withLockfileTransaction(projectRoot, async (root) => {
    await readLockfile(root);
    await atomicallyWriteLockfile(root, lockfile, hooks);
  }, hooks);
};

export const upsertInstalledSkill = async (
  projectRoot: string,
  skill: RegistrySkill,
  input: { targetAgent: string; scope: InstallScope; installedPath: string; audit: AuditReport },
  hooks: LockfileTransactionHooks = {},
): Promise<InstalledSkill> =>
  withLockfileTransaction(projectRoot, async (root) => {
    const lockfile = await readLockfile(root);
    const installed: InstalledSkill = {
      skillId: skill.manifest.id,
      version: skill.manifest.version,
      checksum: input.audit.checksum,
      targetAgent: input.targetAgent,
      scope: input.scope,
      installedPath: input.installedPath,
      source: skill.manifest.source,
      audit: { riskLevel: input.audit.riskLevel, securityScore: input.audit.securityScore, findings: input.audit.findings },
    };
    await atomicallyWriteLockfile(root, {
      schemaVersion: "1.0",
      installed: [
        ...lockfile.installed.filter((e) => !(e.skillId === skill.manifest.id && e.targetAgent === input.targetAgent && e.scope === input.scope)),
        installed,
      ],
    }, hooks);
    return installed;
  }, hooks);

export const removeInstalledSkillEntries = async (
  projectRoot: string,
  criteria: { skillId: string; targetAgent?: string; scope?: InstallScope },
  hooks: LockfileTransactionHooks = {},
): Promise<Lockfile> => {
  const scope = criteria.scope ?? "repo";
  return withLockfileTransaction(projectRoot, async (root) => {
    const lockfile = await readLockfile(root);
    const next: Lockfile = {
      schemaVersion: "1.0",
      installed: lockfile.installed.filter(
        (e) => e.skillId !== criteria.skillId || (criteria.targetAgent !== undefined && e.targetAgent !== criteria.targetAgent) || e.scope !== scope,
      ),
    };
    await atomicallyWriteLockfile(root, next, hooks);
    return next;
  }, hooks);
};

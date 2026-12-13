import { lstat, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { lockfilePath, readLockfile, removeInstalledSkillEntries } from "../lockfile/index.ts";
import { loadLocalRegistry } from "../registry/index.ts";
import { assertInstalledMatches } from "../runtime/strict/service.ts";
import type { InstallScope } from "../types.ts";
import { getAgentSkillsDir, getCanonicalSkillsDir, slugFromSkill } from "./codex.ts";
import { InvalidInstalledPathError, resolveInstalledSkillRoot, resolvePathForScope } from "./installed-path.ts";

export type UninstallOptions = {
  projectRoot: string;
  skillId: string;
  targetAgent?: string;
  scope?: InstallScope;
  dryRun?: boolean;
  registryRoot?: string;
};

export type UninstallPlan = {
  skillId: string;
  targetAgent?: string;
  scope: InstallScope;
  dryRun: boolean;
  wouldRemove: string[];
  wouldUpdate: string[];
  warnings: string[];
};

export type UninstallResult = { plan: UninstallPlan; applied: boolean };

export const planUninstall = async (options: UninstallOptions): Promise<UninstallPlan> => {
  const projectRoot = path.resolve(options.projectRoot);
  const scope = options.scope ?? "repo";
  const lockfile = await readLockfile(projectRoot);
  const matching = lockfile.installed.filter(
    (e) => e.skillId === options.skillId && (!options.targetAgent || e.targetAgent === options.targetAgent) && e.scope === scope,
  );
  if (matching.length === 0) {
    return { skillId: options.skillId, targetAgent: options.targetAgent, scope, dryRun: options.dryRun ?? true, wouldRemove: [], wouldUpdate: [], warnings: [`Skill ${options.skillId} is not installed.`] };
  }

  const registrySkill = (await loadLocalRegistry(options.registryRoot)).find((s) => s.manifest.id === options.skillId);
  if (!registrySkill) throw new Error(`Cannot uninstall skill ${options.skillId}: skill package is missing from local registry.`);

  const slug = slugFromSkill(registrySkill);
  const wouldRemove: string[] = [];
  const warnings: string[] = [];
  const remaining = lockfile.installed.filter((e) => e.skillId === options.skillId && e.scope === scope && !matching.includes(e));
  let canonicalVerified = false;

  for (const entry of matching) {
    if (entry.checksum !== registrySkill.checksum) throw new Error(`Cannot uninstall skill ${entry.skillId}: lockfile checksum does not match local registry.`);
    const expectedAgentDir = path.resolve(getAgentSkillsDir(entry.targetAgent, { projectRoot, scope: entry.scope }), slug);
    const expectedCanonicalDir = path.resolve(getCanonicalSkillsDir({ projectRoot, scope: entry.scope }), slug);
    const resolvedInstalledPath = resolvePathForScope(projectRoot, entry.scope, entry.installedPath);
    if (resolvedInstalledPath !== expectedAgentDir) {
      throw new Error(`Cannot uninstall skill ${entry.skillId}: lockfile installedPath "${entry.installedPath}" does not match expected managed installation directory for ${entry.targetAgent}.`);
    }

    let resolvedRoot: string;
    try {
      resolvedRoot = await resolveInstalledSkillRoot(projectRoot, entry.installedPath, entry.scope);
    } catch (error) {
      if (error instanceof InvalidInstalledPathError && error.message.includes("does not exist")) {
        warnings.push(`Installed path for ${entry.skillId} (${entry.installedPath}) does not exist; stale lockfile entry will be removed.`);
        continue;
      }
      throw new Error(`Cannot uninstall skill ${entry.skillId}: invalid installed path "${entry.installedPath}": ${(error as Error).message}`);
    }

    const matchError = await assertInstalledMatches(registrySkill, resolvedRoot, entry.checksum).catch((err) => err);
    if (matchError) throw new Error(`Cannot uninstall modified skill ${entry.skillId}: ${matchError.message}`);

    const [realCanonical, realResolved] = await Promise.all([
      realpath(expectedCanonicalDir).catch(() => expectedCanonicalDir),
      realpath(resolvedRoot).catch(() => resolvedRoot),
    ]);
    if (resolvedRoot === expectedCanonicalDir || realResolved === realCanonical) canonicalVerified = true;
    if (!(resolvedInstalledPath === expectedCanonicalDir && remaining.length > 0)) wouldRemove.push(resolvedInstalledPath);
  }

  if (remaining.length === 0 && canonicalVerified) {
    const expectedCanonicalDir = path.resolve(getCanonicalSkillsDir({ projectRoot, scope }), slug);
    if (await lstat(expectedCanonicalDir).catch(() => undefined)) wouldRemove.push(expectedCanonicalDir);
  }

  return {
    skillId: options.skillId, targetAgent: options.targetAgent, scope, dryRun: options.dryRun ?? true,
    wouldRemove: [...new Set(wouldRemove)], wouldUpdate: [lockfilePath(projectRoot)], warnings,
  };
};

export const applyUninstall = async (options: UninstallOptions): Promise<UninstallResult> => {
  const plan = await planUninstall(options);
  if (plan.warnings.some((w) => w.includes("is not installed"))) return { plan, applied: false };
  for (const target of plan.wouldRemove) {
    if (await lstat(target).catch(() => undefined)) await rm(target, { recursive: true, force: true });
  }
  await removeInstalledSkillEntries(path.resolve(options.projectRoot), {
    skillId: options.skillId, targetAgent: options.targetAgent, scope: options.scope,
  });
  return { plan: { ...plan, dryRun: false }, applied: true };
};

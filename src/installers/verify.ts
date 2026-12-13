import path from "node:path";
import { readLockfile } from "../lockfile/index.ts";
import { loadLocalRegistry } from "../registry/index.ts";
import { assertInstalledMatches } from "../runtime/strict/service.ts";
import type { InstallScope } from "../types.ts";
import { getAgentSkillsDir, slugFromSkill } from "./codex.ts";
import { InvalidInstalledPathError, resolveInstalledSkillRoot, resolvePathForScope } from "./installed-path.ts";

export type VerificationStatus = "verified" | "missing" | "modified" | "invalid-path";
export type SkillVerificationResult = {
  skillId: string; targetAgent: string; scope: string; installedPath: string; status: VerificationStatus; reason?: string;
};
export type ProjectVerificationResult = { projectRoot: string; verified: boolean; entries: SkillVerificationResult[] };

export const verifyInstalledSkills = async (options: {
  projectRoot: string; registryRoot?: string; skillId?: string; targetAgent?: string;
}): Promise<ProjectVerificationResult> => {
  const projectRoot = path.resolve(options.projectRoot);
  const [lockfile, registry] = await Promise.all([readLockfile(projectRoot), loadLocalRegistry(options.registryRoot)]);
  const filtered = lockfile.installed.filter(
    (e) => (!options.skillId || e.skillId === options.skillId) && (!options.targetAgent || e.targetAgent === options.targetAgent),
  );
  const entries: SkillVerificationResult[] = [];

  for (const entry of filtered) {
    const base = { skillId: entry.skillId, targetAgent: entry.targetAgent, scope: entry.scope, installedPath: entry.installedPath };
    const registrySkill = registry.find((s) => s.manifest.id === entry.skillId);
    if (!registrySkill) {
      entries.push({ ...base, status: "modified", reason: `Skill ${entry.skillId} not found in local registry.` });
      continue;
    }
    const expectedDir = path.resolve(getAgentSkillsDir(entry.targetAgent, { projectRoot, scope: entry.scope as InstallScope }), slugFromSkill(registrySkill));
    if (resolvePathForScope(projectRoot, entry.scope, entry.installedPath) !== expectedDir) {
      entries.push({ ...base, status: "invalid-path", reason: `Lockfile installedPath does not match expected managed installation directory for ${entry.targetAgent}.` });
      continue;
    }
    let installedRoot: string;
    try {
      installedRoot = await resolveInstalledSkillRoot(projectRoot, entry.installedPath, entry.scope as InstallScope);
    } catch (error) {
      const missing = error instanceof InvalidInstalledPathError && error.message.includes("does not exist");
      entries.push({ ...base, status: missing ? "missing" : "invalid-path", reason: missing ? "Installed skill directory does not exist." : (error instanceof Error ? error.message : String(error)) });
      continue;
    }
    if (entry.checksum !== registrySkill.checksum) {
      entries.push({ ...base, status: "modified", reason: `Lockfile checksum does not match registry skill ${entry.skillId}.` });
      continue;
    }
    try {
      await assertInstalledMatches(registrySkill, installedRoot, entry.checksum);
    } catch {
      entries.push({ ...base, status: "modified", reason: "Installed skill content does not match the locked package." });
      continue;
    }
    entries.push({ ...base, status: "verified" });
  }

  return { projectRoot, verified: entries.length > 0 && entries.every((r) => r.status === "verified"), entries };
};

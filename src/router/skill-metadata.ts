import path from "node:path";
import { readFile } from "node:fs/promises";
import { auditSkill } from "../audit/index.ts";
import "../domains/bundled.ts";
import { resolveDomainPackForSkill } from "../domains/registry.ts";
import { resolveInstalledSkillRoot } from "../installers/installed-path.ts";
import { readLockfile } from "../lockfile/index.ts";
import { validateJsonSchema } from "../runtime/strict/json-schema.ts";
import { assertInstalledMatches } from "../runtime/strict/service.ts";
import type { InstalledSkill, RegistrySkill } from "../types.ts";
import type { RouterFixturePack } from "./fixtures.ts";
import type { RouterSkillMetadata } from "./retrieval.ts";
import { routerRecordDigest } from "./store.ts";

export const routerSkillMetadataRequiredFields = [
  "id", "displayName", "version", "riskLevel", "domains", "roles", "actions", "artifactTypes",
  "intentTags", "technologyTags", "qualityGoals", "packageChecksum", "source", "installed",
  "lockfileMatch", "installedFileSetMatch", "auditPassed", "auditDigest", "strictContract",
  "contractInputAccepted", "contractMustRead", "instructionBytes",
] as const;

export const assertRouterSkillMetadataContract = (metadata: RouterSkillMetadata): RouterSkillMetadata => {
  const missing = routerSkillMetadataRequiredFields.filter((f) => metadata[f] === undefined);
  if (missing.length) throw new Error(`Router skill metadata violates the required-field contract: missing ${missing.join(", ")} for ${metadata.id ?? "unknown"}.`);
  return metadata;
};

export type RouterSkillMetadataBuildSource =
  | { kind: "registry"; skill: RegistrySkill }
  | { kind: "fixture"; skill: RouterFixturePack["skills"][number]; installed: boolean };

export type RouterSkillMetadataBuildInput = {
  source: RouterSkillMetadataBuildSource;
  projectRoot: string;
  targetAgent: string;
  inputs: Record<string, Record<string, unknown>>;
  intent?: string;
  installed?: InstalledSkill[];
};

export type RouterSkillMetadataBuildResult = {
  metadata: RouterSkillMetadata;
  installedRoot?: string;
  entry?: InstalledSkill;
};

const buildRegistryMetadata = async (
  input: Omit<RouterSkillMetadataBuildInput, "source">,
  skill: RegistrySkill,
): Promise<RouterSkillMetadataBuildResult | undefined> => {
  const r = skill.manifest.routing;
  if (!r?.roles || !r.domains || !r.actions || !r.artifactTypes || !r.intentTags || !r.technologyTags || !r.qualityGoals) return undefined;
  const audit = await auditSkill(skill);
  const entries = input.installed ?? (await readLockfile(input.projectRoot)).installed;
  const entry = entries.find((e) => e.skillId === skill.manifest.id && e.targetAgent === input.targetAgent && e.scope === "repo");
  const installedRoot = entry ? await resolveInstalledSkillRoot(input.projectRoot, entry.installedPath).catch(() => undefined) : undefined;
  const installed = Boolean(entry && installedRoot && entry.checksum === skill.checksum && await assertInstalledMatches(skill, installedRoot, entry.checksum).then(() => true).catch(() => false));
  const contract = skill.executionContract;
  const contractInputAccepted = contract
    ? validateJsonSchema(JSON.parse(await readFile(path.join(skill.path, contract.inputSchema), "utf8")) as Record<string, unknown>, input.inputs[skill.manifest.id] ?? {}).length === 0
    : false;
  const domainPack = resolveDomainPackForSkill(skill.manifest.id);
  return {
    metadata: assertRouterSkillMetadataContract({
      id: skill.manifest.id,
      displayName: skill.manifest.displayName,
      version: skill.manifest.version,
      riskLevel: skill.manifest.riskLevel,
      domains: r.domains, roles: r.roles, actions: r.actions, artifactTypes: r.artifactTypes,
      intentTags: r.intentTags, technologyTags: r.technologyTags, qualityGoals: r.qualityGoals,
      environmentSignals: r.environmentSignals,
      ...(contract?.applicability?.op === "signal" ? {
        applicabilitySignal: { collection: contract.applicability.collection, name: contract.applicability.name, minConfidence: contract.applicability.minConfidence ?? 0.5 },
      } : {}),
      requiredCapabilities: [...new Set([...(r.requiredCapabilities ?? []), ...(skill.manifest.verification?.requiredCapabilities ?? [])])],
      routingRequiredCapabilities: r.requiredCapabilities ?? [],
      verificationRequiredCapabilities: skill.manifest.verification?.requiredCapabilities ?? [],
      strictPrerequisiteCapabilities: contract?.prerequisites.flatMap((p) => p.kind === "capability" ? [p.capability] : []) ?? [],
      optionalCapabilities: r.optionalCapabilities,
      complements: r.complements,
      dependencies: skill.manifest.dependencies,
      conflictsWith: skill.manifest.conflictsWith,
      supersedes: skill.manifest.supersedes,
      packageChecksum: skill.checksum,
      source: installed ? "installed" : "bundled-registry",
      installed, lockfileMatch: installed, installedFileSetMatch: installed,
      auditPassed: audit.riskLevel !== "high" && audit.riskLevel !== "block" && audit.checksum === skill.checksum,
      auditDigest: routerRecordDigest(audit),
      strictContract: contract ? "valid" : "missing",
      contractInputAccepted,
      contractMustRead: contract?.mustRead ?? [],
      instructionBytes: Buffer.byteLength(await readFile(skill.skillPath), "utf8"),
      qualityScore: skill.manifest.qualityScore,
      securityScore: skill.manifest.securityScore,
      freshnessDate: skill.manifest.freshness?.lastReviewedAt,
      laneAdjustment: domainPack?.routing.laneAdjustment(r.lane, input.intent) ?? 0,
      skillAdjustment: domainPack?.routing.skillAdjustment(skill, input.intent) ?? 0,
      supportedTargets: [...new Set([
        ...skill.manifest.supportedAgents,
        ...Object.entries(skill.manifest.compatibility ?? {}).filter(([, c]) => c.level !== "unsupported").map(([a]) => a),
      ])],
    }),
    ...(installedRoot && installed ? { installedRoot } : {}),
    ...(installed && entry ? { entry } : {}),
  };
};

export const buildRouterSkillMetadata = async (input: RouterSkillMetadataBuildInput): Promise<RouterSkillMetadataBuildResult | undefined> => {
  const { source, ...common } = input;
  if (source.kind === "registry") return buildRegistryMetadata(common, source.skill);
  const { skill, installed } = source;
  return {
    metadata: assertRouterSkillMetadataContract({
      ...skill,
      packageChecksum: routerRecordDigest(skill.id),
      source: installed ? "installed" : "test-fixture-registry",
      installed, lockfileMatch: installed, installedFileSetMatch: installed,
      auditPassed: true,
      auditDigest: routerRecordDigest({ skillId: skill.id, fixture: true }),
      contractInputAccepted: installed && skill.strictContract === "valid",
      contractMustRead: ["SKILL.md"],
    }),
  };
};

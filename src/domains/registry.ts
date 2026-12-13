import { readdir, readFile, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { defaultDomainsRoot, packageRoot } from "../paths.ts";
import { parseValidatorId, validatorIdPattern } from "../runtime/strict/validator-id.ts";
import { objectDepth, normalizeMetadataToken, routerMetadataLimits, validateMetadataArray } from "../router/metadata.ts";
import { isCanonicalId } from "../router/canonical.ts";
import type { DomainCapability, DomainOwnershipRule, DomainPack, DomainPackManifest, DomainPackRegistration } from "./types.ts";

const capabilities = new Set<DomainCapability>(["project-signals", "intent-routing", "structured-artifacts", "verification", "repair", "evaluation"]);
const domainFields = new Set(["schemaVersion", "id", "displayName", "description", "version", "releaseVersion", "coreApi", "skillIdPrefix", "capabilities", "artifacts", "ownership", "routing", "targetSurface"]);
const artifactFields = new Set(["intents", "schemas", "recipes", "rules", "examples", "workflows", "validators", "evalSuite", "capabilityRecords"]);
const artifactFieldsV11 = new Set([...artifactFields, "routingVocabulary"]);
const artifactFieldsV12 = new Set([...artifactFieldsV11, "releaseManifest"]);
const ownershipFields = new Set(["intent", "primarySkill", "supportingSkills", "requiresEvidence"]);
const routingFields = ["aliases", "intentTags", "artifactTypes", "technologyTags", "projectTags"] as const;
const evidenceFields = new Set(["kind", "id", "allowedSources"]);
const evidenceKinds = new Set(["domain", "action", "artifact", "intent", "technology", "quality", "constraint", "acceptance"]);
const evidenceSources = new Set(["prompt-exact", "prompt-normalized", "prompt-inferred"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((e) => typeof e === "string" && e.trim() !== "");
const safeRelativePath = (v: string) => !/^[A-Za-z]:/.test(v) && !path.isAbsolute(v) && !v.replace(/\\/g, "/").split("/").includes("..");
const boundedSafePath = (v: string) => v.length > 0 && v.length <= 256 && safeRelativePath(v);
const artifactPathArray = (v: unknown): v is string[] => isStringArray(v) && v.length <= 64 && new Set(v).size === v.length && v.every(boundedSafePath);

export const validateDomainPackManifest = (input: unknown): string[] => {
  const issues: string[] = [];
  if (!isRecord(input)) return ["domain manifest must be an object"];
  if (objectDepth(input) > routerMetadataLimits.maxObjectDepth) issues.push(`domain manifest object depth must not exceed ${routerMetadataLimits.maxObjectDepth}`);
  for (const k of Object.keys(input)) if (!domainFields.has(k)) issues.push(`${k} is an unknown property`);
  const sv = input.schemaVersion;
  if (sv !== "1.0" && sv !== "1.1" && sv !== "1.2") issues.push("schemaVersion must be 1.0, 1.1, or 1.2");
  for (const k of ["id", "displayName", "version", "coreApi", "skillIdPrefix"] as const) {
    if (typeof input[k] !== "string" || !input[k].trim()) issues.push(`${k} is required`);
  }
  if (input.description !== undefined && (typeof input.description !== "string" || !input.description.trim())) issues.push("description must be a non-empty string when provided");
  if (input.targetSurface !== undefined && (typeof input.targetSurface !== "string" || !isCanonicalId(input.targetSurface))) issues.push("targetSurface must be a safe slug when provided");
  if (sv === "1.2") {
    if (typeof input.releaseVersion !== "string" || !input.releaseVersion.trim()) issues.push("releaseVersion is required for schemaVersion 1.2");
  } else if (input.releaseVersion !== undefined) issues.push("releaseVersion is only supported by schemaVersion 1.2");
  if (typeof input.id === "string" && !isCanonicalId(input.id)) issues.push("id must be a safe slug");
  if (typeof input.skillIdPrefix === "string" && !input.skillIdPrefix.endsWith(".")) issues.push("skillIdPrefix must end with a dot");
  if (!isStringArray(input.capabilities)) issues.push("capabilities must be a non-empty string array");
  else for (const c of input.capabilities) if (!capabilities.has(c as DomainCapability)) issues.push(`unsupported capability: ${c}`);

  if (!isRecord(input.artifacts)) {
    issues.push("artifacts must be an object");
  } else {
    const allowed = sv === "1.2" ? artifactFieldsV12 : sv === "1.1" ? artifactFieldsV11 : artifactFields;
    for (const k of Object.keys(input.artifacts)) if (!allowed.has(k)) issues.push(`artifacts.${k} is an unknown property`);
    for (const k of ["intents", "schemas", "recipes", "workflows", "validators"] as const) {
      if (!artifactPathArray(input.artifacts[k])) issues.push(`artifacts.${k} must be a unique bounded safe string array`);
    }
    for (const k of ["rules", "examples", "capabilityRecords"] as const) {
      if (input.artifacts[k] !== undefined && !artifactPathArray(input.artifacts[k])) issues.push(`artifacts.${k} must be a unique bounded safe string array`);
    }
    const checkOptPath = (k: string) => {
      const v = (input.artifacts as Record<string, unknown>)[k];
      if (v !== undefined && (typeof v !== "string" || !boundedSafePath(v))) issues.push(`artifacts.${k} must be a safe relative path`);
    };
    if (sv === "1.2") checkOptPath("releaseManifest");
    checkOptPath("evalSuite");
    if (sv === "1.1" || sv === "1.2") checkOptPath("routingVocabulary");
  }

  if (!Array.isArray(input.ownership) || input.ownership.length === 0) {
    issues.push("ownership must be a non-empty array");
  } else {
    const intents = new Set<string>();
    for (const [i, rule] of input.ownership.entries()) {
      if (!isRecord(rule)) { issues.push(`ownership[${i}] must be an object`); continue; }
      for (const k of Object.keys(rule)) if (!ownershipFields.has(k)) issues.push(`ownership[${i}].${k} is an unknown property`);
      if (typeof rule.intent !== "string" || !rule.intent.trim()) issues.push(`ownership[${i}].intent is required`);
      else if (intents.has(rule.intent)) issues.push(`duplicate ownership intent: ${rule.intent}`);
      else intents.add(rule.intent);
      if (typeof rule.primarySkill !== "string" || !rule.primarySkill.trim()) issues.push(`ownership[${i}].primarySkill is required`);
      if (!isStringArray(rule.supportingSkills)) issues.push(`ownership[${i}].supportingSkills must be a string array`);
      if (rule.requiresEvidence !== undefined) {
        if (sv === "1.0") {
          if (!isStringArray(rule.requiresEvidence)) issues.push(`ownership[${i}].requiresEvidence must be a string array`);
        } else if (!Array.isArray(rule.requiresEvidence)) {
          issues.push(`ownership[${i}].requiresEvidence must be an array of typed references`);
        } else {
          for (const [ei, ev] of rule.requiresEvidence.entries()) {
            const at = `ownership[${i}].requiresEvidence[${ei}]`;
            if (!isRecord(ev)) { issues.push(`${at} must be an object`); continue; }
            for (const k of Object.keys(ev)) if (!evidenceFields.has(k)) issues.push(`${at}.${k} is an unknown property`);
            if (!evidenceKinds.has(ev.kind as string)) issues.push(`${at}.kind is invalid`);
            if (typeof ev.id !== "string" || !isCanonicalId(ev.id)) issues.push(`${at}.id must be a safe slug`);
            if (!isStringArray(ev.allowedSources) || ev.allowedSources.length === 0 || new Set(ev.allowedSources).size !== ev.allowedSources.length || ev.allowedSources.some((s) => !evidenceSources.has(s))) {
              issues.push(`${at}.allowedSources is invalid`);
            }
          }
        }
      }
    }
  }

  if (input.routing !== undefined) {
    if (!isRecord(input.routing)) issues.push("routing must be an object");
    else {
      for (const k of Object.keys(input.routing)) if (!routingFields.includes(k as typeof routingFields[number])) issues.push(`routing.${k} is an unknown property`);
      for (const k of routingFields) for (const iss of validateMetadataArray(input.routing[k], `routing.${k}`)) issues.push(`${iss.path}: ${iss.message}`);
      if (Array.isArray(input.routing.aliases) && typeof input.id === "string") {
        input.routing.aliases.forEach((alias, idx) => {
          if (typeof alias === "string" && normalizeMetadataToken(alias) === normalizeMetadataToken(input.id as string)) {
            issues.push(`routing.aliases[${idx}] conflicts with the canonical domain id`);
          }
        });
      }
    }
  }
  return issues;
};

export const loadBundledDomainManifestSync = (input: { domainId: string; manifestUrl: URL }): DomainPackManifest => {
  const bytes = readFileSync(input.manifestUrl);
  if (bytes.byteLength > routerMetadataLimits.maxManifestBytes) throw new Error(`Domain manifest exceeds ${routerMetadataLimits.maxManifestBytes} bytes: ${input.manifestUrl.pathname}`);
  const manifest = JSON.parse(bytes.toString("utf8")) as unknown;
  const issues = validateDomainPackManifest(manifest);
  if (issues.length > 0) throw new Error(`Invalid domain manifest at ${input.manifestUrl.pathname}: ${issues.join("; ")}`);
  if ((manifest as DomainPackManifest).id !== input.domainId) throw new Error(`Domain manifest id must match bundled domain id: ${input.domainId}`);
  return manifest as DomainPackManifest;
};

const registered = new Map<string, DomainPack>();
export { parseValidatorId, validatorIdPattern };

export const validateDomainValidatorRegistrations = (input: { domainId: string; validators?: string[] }): string[] => {
  if (input.validators === undefined) return [];
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const [i, id] of input.validators.entries()) {
    const m = validatorIdPattern.exec(id);
    if (!m) issues.push(`validators[${i}] must be a <domain>/<name> validator id`);
    else if (m[1] === "core") issues.push(`validators[${i}] cannot register a core validator`);
    else if (m[1] !== input.domainId) issues.push(`validators[${i}] must be owned by domain ${input.domainId}`);
    if (seen.has(id)) issues.push(`duplicate validator id ${id}`);
    seen.add(id);
  }
  return issues;
};

export const registerDomainPack = (reg: DomainPackRegistration): DomainPack => {
  const issues = validateDomainPackManifest(reg.manifest);
  if (issues.length > 0) throw new Error(`Invalid domain pack ${reg.manifest.id}: ${issues.join("; ")}`);
  if (registered.has(reg.manifest.id)) throw new Error(`Domain pack already registered: ${reg.manifest.id}`);
  const vIssues = validateDomainValidatorRegistrations({ domainId: reg.manifest.id, validators: reg.validators });
  if (vIssues.length > 0) throw new Error(`Invalid domain pack ${reg.manifest.id}: ${vIssues.join("; ")}`);
  const declared = new Set(reg.validators ?? []);
  for (const vid of Object.keys(reg.validatorEvaluators ?? {})) {
    const m = validatorIdPattern.exec(vid);
    if (!m || m[1] !== reg.manifest.id || !declared.has(vid)) {
      throw new Error(`Invalid domain pack ${reg.manifest.id}: validator evaluator ${vid} is not declared by a matching validator id.`);
    }
  }
  const pack: DomainPack = {
    manifest: reg.manifest,
    routing: reg.routing,
    ...(reg.runPolicy ? { runPolicy: reg.runPolicy } : {}),
    ...(reg.validators ? { validators: [...reg.validators].sort() } : {}),
    ...(reg.validatorEvaluators ? { validatorEvaluators: { ...reg.validatorEvaluators } } : {}),
    root: reg.root ?? "",
  };
  registered.set(pack.manifest.id, pack);
  return pack;
};

export const unregisterDomainPack = (id: string) => registered.delete(id);
export const listDomainPacks = () => [...registered.values()].sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
export const getDomainPack = (id: string) => registered.get(id);
export const resolveDomainPackForSkill = (skillId: string) => listDomainPacks().find((p) => skillId.startsWith(p.manifest.skillIdPrefix));

export const readDomainPackManifest = async (id: string, domainsRoot = defaultDomainsRoot): Promise<DomainPackManifest> => {
  const mp = path.join(domainsRoot, id, "domain.manifest.json");
  const text = await readFile(mp, "utf8");
  if (Buffer.byteLength(text, "utf8") > routerMetadataLimits.maxManifestBytes) throw new Error(`Domain manifest exceeds ${routerMetadataLimits.maxManifestBytes} bytes: ${mp}`);
  const manifest = JSON.parse(text) as unknown;
  const issues = validateDomainPackManifest(manifest);
  if (issues.length > 0) throw new Error(`Invalid domain manifest at ${mp}: ${issues.join("; ")}`);
  return manifest as DomainPackManifest;
};

export type BundledRouterPack = DomainPackManifest & { routing: NonNullable<DomainPackManifest["routing"]>; root: string };

export const loadBundledRouterPacks = async (domainsRoot = defaultDomainsRoot): Promise<BundledRouterPack[]> => {
  const entries = (await readdir(domainsRoot, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
  if (entries.length > routerMetadataLimits.maxDomainPacks) throw new Error(`Domain registry exceeds ${routerMetadataLimits.maxDomainPacks} packs`);
  const packs: BundledRouterPack[] = [];
  for (const e of entries) {
    if (!e.isDirectory() || !isCanonicalId(e.name)) throw new Error(`Unsupported domain registry entry: ${e.name}`);
    const manifest = await readDomainPackManifest(e.name, domainsRoot);
    if (manifest.id !== e.name) throw new Error(`Domain manifest id must match folder name: ${e.name}`);
    if (!manifest.routing) throw new Error(`Domain manifest ${manifest.id} is missing router metadata`);
    packs.push({ ...manifest, routing: manifest.routing, root: path.join(domainsRoot, e.name) });
  }
  const claimed = new Map<string, string>();
  for (const pack of packs) {
    for (const v of [pack.id, ...pack.routing.aliases]) {
      const norm = normalizeMetadataToken(v);
      const owner = claimed.get(norm);
      if (owner && owner !== pack.id) throw new Error(`Domain id or alias ${v} conflicts between ${owner} and ${pack.id}`);
      claimed.set(norm, pack.id);
    }
  }
  return packs;
};

export const inspectDomainPack = (pack: DomainPack) => ({ ...pack.manifest, root: pack.root, ownership: pack.manifest.ownership as DomainOwnershipRule[] });

export const resolveDomainEvalSuitePath = async (pack: DomainPack): Promise<string | undefined> => {
  const evalSuite = pack.manifest.artifacts.evalSuite;
  if (!evalSuite) return undefined;
  const resolved = path.resolve(packageRoot, evalSuite);
  if (!resolved.startsWith(`${packageRoot}${path.sep}`)) throw new Error(`Domain eval suite escapes package root: ${evalSuite}`);
  if (!(await stat(resolved).catch(() => undefined))?.isFile()) throw new Error(`Domain eval suite does not exist: ${resolved}`);
  return resolved;
};

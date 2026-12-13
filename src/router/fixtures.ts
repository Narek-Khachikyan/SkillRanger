import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isCanonicalId } from "./canonical.ts";
import { taskActionIds, type RiskLevel, type RouterSkillRole, type TaskAction } from "./types.ts";
import type { RequiredEvidenceRef } from "../domains/types.ts";
import type { RoutingVocabularyFile } from "./vocabulary/types.ts";

export const routerEvalRoutingDate = "2026-07-19" as const;

export type RouterGoldenExpected = {
  status: "prepared" | "clarification_required" | "decomposition_required" | "no_matching_skills" | "strict_requirements_unmet" | "context_budget_exceeded";
  domainIds: string[]; reasonCode?: string; requiredSignals?: string[]; primarySkillId?: string;
  requiredPrimaryExclusionReasons?: Record<string, string[]>; requiredCompanionSkillIds?: string[];
  allowedOptionalSkillIds?: string[]; requiredSkillIds?: string[]; forbiddenSkillIds?: string[];
};
export type RouterGoldenCase = {
  id: string; prompt: string; fixture: "empty" | "frontend" | "synthetic"; registry: "bundled" | "test-fixture";
  strict: boolean; capabilities: string[]; expected: RouterGoldenExpected;
  reviewNote?: "router/2.0 decomposition contract" | "router/2.1 pipeline migration corpus delta";
};
export type RouterFixtureDomain = {
  id: string; displayName: string; targetSurface?: string;
  routing: { aliases: string[]; intentTags: string[]; artifactTypes: string[]; technologyTags: string[]; projectTags: string[] };
};
export type RouterFixturePackBase = {
  domain: RouterFixtureDomain;
  skills: Array<{
    id: string; displayName: string; version: string; riskLevel: RiskLevel; roles: RouterSkillRole[];
    domains: string[]; actions: TaskAction[]; artifactTypes: string[]; intentTags: string[];
    technologyTags: string[]; environmentSignals: string[]; qualityGoals: string[];
    requiredCapabilities: string[]; optionalCapabilities: string[]; complements: string[];
    dependencies: string[]; conflictsWith: string[]; supersedes: string[];
    instructionBytes: number; strictContract: "valid" | "missing" | "input-required";
  }>;
};
export type RouterFixturePack =
  | (RouterFixturePackBase & { schemaVersion: "router-fixture-pack/1.0" })
  | (Omit<RouterFixturePackBase, "domain"> & {
      schemaVersion: "router-fixture-pack/1.1";
      domain: RouterFixtureDomain & { ownership?: Array<{ intent: string; primarySkill: string; supportingSkills: string[]; requiresEvidence?: RequiredEvidenceRef[] }> };
      vocabulary?: RoutingVocabularyFile;
    });

const goldenStatuses = new Set(["prepared", "clarification_required", "decomposition_required", "no_matching_skills", "strict_requirements_unmet", "context_budget_exceeded"]);
const riskLevels = new Set<RiskLevel>(["low", "medium", "high", "block"]);
const routerRoles = new Set<RouterSkillRole>(["environment", "primary", "companion", "verification", "agent-context"]);
const taskActions = new Set<TaskAction>(taskActionIds);
const strictContracts = new Set(["valid", "missing", "input-required"]);
const signalPrefixes = new Set(["action", "artifact", "intent", "technology", "quality", "domain", "constraint", "acceptance"]);
const fixtureTypes = new Set(["empty", "frontend", "synthetic"]);
const registryTypes = new Set(["bundled", "test-fixture"]);
const reviewNotes = new Set(["router/2.0 decomposition contract", "router/2.1 pipeline migration corpus delta"]);
const routingKeys = ["aliases", "intentTags", "artifactTypes", "technologyTags", "projectTags"];
const skillCanonArrKeys = ["artifactTypes", "intentTags", "technologyTags", "qualityGoals", "requiredCapabilities", "optionalCapabilities", "complements", "dependencies", "conflictsWith", "supersedes"];
const skillKeys = ["id", "displayName", "version", "riskLevel", "roles", "domains", "actions", "environmentSignals", "instructionBytes", "strictContract", ...skillCanonArrKeys];

const record = (v: unknown, at: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${at} must be an object`);
  return v as Record<string, unknown>;
};
const exactKeys = (v: Record<string, unknown>, req: string[], opt: string[], at: string) => {
  const allowed = new Set([...req, ...opt]);
  const unknown = Object.keys(v).find((k) => !allowed.has(k));
  if (unknown) throw new Error(`${at} contains unknown property ${unknown}`);
  const missing = req.find((k) => !Object.hasOwn(v, k));
  if (missing) throw new Error(`${at} is missing required property ${missing}`);
};
const str = (v: unknown, at: string) => { if (typeof v !== "string" || !v.length) throw new Error(`${at} must be a non-empty string`); return v; };
const id = (v: unknown, at: string) => { const r = str(v, at); if (!isCanonicalId(r)) throw new Error(`${at} must be a canonical ID`); return r; };
const strArr = (v: unknown, at: string, canonical = true) => {
  if (!Array.isArray(v)) throw new Error(`${at} must be an array`);
  const r = v.map((item, i) => canonical ? id(item, `${at}[${i}]`) : str(item, `${at}[${i}]`));
  if (new Set(r).size !== r.length) throw new Error(`${at} must contain unique values`);
  return r;
};
const enumArr = <T extends string>(v: unknown, allowed: Set<T>, at: string): T[] => {
  const r = strArr(v, at, false);
  if (r.some((item) => !allowed.has(item as T))) throw new Error(`${at} contains an invalid value`);
  return r as T[];
};
const parseJson = async (fp: string) => {
  try { return JSON.parse(await readFile(fp, "utf8")) as unknown; } catch (cause) { throw new Error(`invalid router fixture JSON at ${fp}`, { cause }); }
};

export const loadRouterGoldenCases = async (filePath: string): Promise<RouterGoldenCase[]> => {
  const parsed = await parseJson(filePath);
  if (!Array.isArray(parsed) || !parsed.length) throw new Error("router golden cases must be a non-empty array");
  const cases = parsed.map((input, i): RouterGoldenCase => {
    const at = `router case ${i}`, v = record(input, at);
    exactKeys(v, ["id", "prompt", "fixture", "registry", "strict", "capabilities", "expected"], ["reviewNote"], at);
    id(v.id, `${at}.id`); str(v.prompt, `${at}.prompt`);
    if (!fixtureTypes.has(v.fixture as string)) throw new Error(`${at}.fixture is invalid`);
    if (!registryTypes.has(v.registry as string)) throw new Error(`${at}.registry is invalid`);
    if (typeof v.strict !== "boolean") throw new Error(`${at}.strict must be a boolean`);
    strArr(v.capabilities, `${at}.capabilities`);
    const exp = record(v.expected, `${at}.expected`);
    exactKeys(exp, ["status", "domainIds"], ["reasonCode", "requiredSignals", "primarySkillId", "requiredPrimaryExclusionReasons", "requiredCompanionSkillIds", "allowedOptionalSkillIds", "requiredSkillIds", "forbiddenSkillIds"], `${at}.expected`);
    if (!goldenStatuses.has(exp.status as string)) throw new Error(`${at}.expected.status is invalid`);
    strArr(exp.domainIds, `${at}.expected.domainIds`);
    if (Object.hasOwn(exp, "reasonCode")) id(exp.reasonCode, `${at}.expected.reasonCode`);
    if (Object.hasOwn(exp, "requiredSignals")) {
      strArr(exp.requiredSignals, `${at}.expected.requiredSignals`, false).forEach((s, si) => {
        const sep = s.indexOf(":");
        if (sep < 0 || !signalPrefixes.has(s.slice(0, sep)) || !isCanonicalId(s.slice(sep + 1))) throw new Error(`${at}.expected.requiredSignals[${si}] must be a canonical signal id`);
      });
    }
    if (Object.hasOwn(exp, "primarySkillId")) id(exp.primarySkillId, `${at}.expected.primarySkillId`);
    if (Object.hasOwn(exp, "requiredPrimaryExclusionReasons")) {
      for (const [sid, vals] of Object.entries(record(exp.requiredPrimaryExclusionReasons, `${at}.expected.requiredPrimaryExclusionReasons`))) {
        id(sid, `${at}.expected.requiredPrimaryExclusionReasons.${sid}`);
        strArr(vals, `${at}.expected.requiredPrimaryExclusionReasons.${sid}`, false);
      }
    }
    for (const k of ["requiredCompanionSkillIds", "allowedOptionalSkillIds", "requiredSkillIds", "forbiddenSkillIds"] as const) {
      if (Object.hasOwn(exp, k)) strArr(exp[k], `${at}.expected.${k}`);
    }
    if (v.reviewNote !== undefined && !reviewNotes.has(v.reviewNote as string)) throw new Error(`${at}.reviewNote is invalid`);
    return structuredClone(v) as RouterGoldenCase;
  });
  if (new Set(cases.map((c) => c.id)).size !== cases.length) throw new Error("router golden case IDs must be unique");
  return cases;
};

const validatePack = (input: unknown, fp: string): RouterFixturePack => {
  const v = record(input, `fixture pack ${fp}`), v11 = v.schemaVersion === "router-fixture-pack/1.1";
  exactKeys(v, ["schemaVersion", "domain", "skills"], v11 ? ["vocabulary"] : [], `fixture pack ${fp}`);
  if (v.schemaVersion !== "router-fixture-pack/1.0" && !v11) throw new Error(`fixture pack ${fp} has an unsupported schemaVersion`);
  const domain = record(v.domain, `fixture pack ${fp}.domain`);
  exactKeys(domain, ["id", "displayName", "routing"], v11 ? ["targetSurface", "ownership"] : ["targetSurface"], `fixture pack ${fp}.domain`);
  const domainId = id(domain.id, `fixture pack ${fp}.domain.id`);
  str(domain.displayName, `fixture pack ${fp}.domain.displayName`);
  if (domain.targetSurface !== undefined) id(domain.targetSurface, `fixture pack ${fp}.domain.targetSurface`);
  const routing = record(domain.routing, `fixture pack ${fp}.domain.routing`);
  exactKeys(routing, routingKeys, [], `fixture pack ${fp}.domain.routing`);
  routingKeys.forEach((k) => strArr(routing[k], `fixture pack ${fp}.domain.routing.${k}`));
  if (!Array.isArray(v.skills)) throw new Error(`fixture pack ${fp}.skills must be an array`);
  const skills = v.skills.map((raw, i) => {
    const at = `fixture pack ${fp}.skills[${i}]`, s = record(raw, at);
    exactKeys(s, skillKeys, [], at);
    id(s.id, `${at}.id`); str(s.displayName, `${at}.displayName`); str(s.version, `${at}.version`);
    if (!riskLevels.has(s.riskLevel as RiskLevel)) throw new Error(`${at}.riskLevel is invalid`);
    enumArr(s.roles, routerRoles, `${at}.roles`);
    if (!strArr(s.domains, `${at}.domains`).includes(domainId)) throw new Error(`${at}.domains must include ${domainId}`);
    enumArr(s.actions, taskActions, `${at}.actions`);
    skillCanonArrKeys.forEach((k) => strArr(s[k], `${at}.${k}`));
    strArr(s.environmentSignals, `${at}.environmentSignals`, false);
    if (!Number.isInteger(s.instructionBytes) || (s.instructionBytes as number) < 1 || (s.instructionBytes as number) > 1_000_000) throw new Error(`${at}.instructionBytes is invalid`);
    if (!strictContracts.has(s.strictContract as string)) throw new Error(`${at}.strictContract is invalid`);
    return s;
  });
  const skillIds = new Set(skills.map((s) => s.id));
  if (skillIds.size !== skills.length) throw new Error(`fixture pack ${fp} has duplicate skill IDs`);
  if (v11 && domain.ownership !== undefined) {
    if (!Array.isArray(domain.ownership)) throw new Error(`fixture pack ${fp}.domain.ownership must be an array`);
    for (const [i, rawRule] of domain.ownership.entries()) {
      const at = `fixture pack ${fp}.domain.ownership[${i}]`, rule = record(rawRule, at);
      exactKeys(rule, ["intent", "primarySkill", "supportingSkills"], ["requiresEvidence"], at);
      id(rule.intent, `${at}.intent`);
      const primarySkill = id(rule.primarySkill, `${at}.primarySkill`), supporting = strArr(rule.supportingSkills, `${at}.supportingSkills`);
      if (!skillIds.has(primarySkill) || supporting.some((sid) => !skillIds.has(sid))) throw new Error(`${at} references an unknown fixture skill`);
      if (rule.requiresEvidence !== undefined && !Array.isArray(rule.requiresEvidence)) throw new Error(`${at}.requiresEvidence must be an array`);
    }
  }
  return structuredClone(v) as RouterFixturePack;
};

export const loadRouterFixturePacks = async (root: string): Promise<RouterFixturePack[]> => {
  const entries = (await readdir(root, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const packs: RouterFixturePack[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !isCanonicalId(entry.name)) throw new Error(`unsupported fixture entry ${entry.name}`);
    const packRoot = path.join(root, entry.name);
    const packEntries = await readdir(packRoot, { withFileTypes: true });
    for (const pe of packEntries) if (pe.name !== "pack.json" || !pe.isFile()) throw new Error(`unsupported fixture entry ${pe.name}`);
    if (!packEntries.some(({ name }) => name === "pack.json")) throw new Error(`fixture pack ${entry.name} is missing pack.json`);
    packs.push(validatePack(await parseJson(path.join(packRoot, "pack.json")), path.join(entry.name, "pack.json")));
  }
  if (new Set(packs.map(({ domain }) => domain.id)).size !== packs.length) throw new Error("fixture domain IDs must be unique");
  const allSkillIds = packs.flatMap(({ skills }) => skills.map((s) => s.id));
  if (new Set(allSkillIds).size !== allSkillIds.length) throw new Error("fixture skill IDs must be unique across packs");
  return packs;
};

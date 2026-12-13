import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { defaultDomainsRoot } from "../../../paths.ts";
import { frontendRecipeIds } from "./catalog.ts";
import type { DesignRule, DesignRuleId, DesignRuleFamily, DesignRuleIndex, DesignRuleLibrary } from "./library-types.ts";
import { designRuleEvidenceStatuses, designRuleFamilies, designRuleIds, designRuleNormativeBaselines } from "./library-types.ts";
import { assertContainedPath, hasOnlyKeys, isNonEmptyStringArray, isRecord, nonEmpty } from "./validate-utils.ts";

const families: DesignRuleFamily[] = [...designRuleFamilies];
const stableRuleIds = new Set<string>(designRuleIds);
const semanticVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ruleKeys = ["schemaVersion", "id", "version", "family", "name", "recipeIds", "preconditions", "intent", "constraints", "rolesConsumed", "responsiveBehavior", "accessibility", "antiPatterns", "verification", "provenance"] as const;
const provenanceKeys = ["source", "page", "state", "productId", "reviewedAt", "capturedAt", "extractionMethod", "extractionSchema", "evidenceStatus"] as const;
const normativeRuleKeys = ["family", "recipeIds", "preconditions", "intent", "constraints", "rolesConsumed", "responsiveBehavior", "accessibility", "antiPatterns", "verification"] as const;
const arrayFields = ["recipeIds", "preconditions", "constraints", "rolesConsumed", "responsiveBehavior", "accessibility", "antiPatterns", "verification"] as const;

const isIsoDate = (value: unknown): value is string => {
  const m = typeof value === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null;
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
};

const resolveRulePath = (root: string, rel: string) =>
  assertContainedPath(root, rel, `Design rule path escapes rules root: ${rel}`);

const validateProvenance = (value: unknown, ruleId: string) => {
  if (!Array.isArray(value) || value.length < 2) throw new Error(`Design rule provenance requires two independent sources: ${ruleId}`);
  for (const e of value) {
    if (!isRecord(e) || !hasOnlyKeys(e, provenanceKeys) || !nonEmpty(e.source)
      || (e.page !== undefined && !nonEmpty(e.page)) || (e.state !== undefined && !nonEmpty(e.state))
      || (e.productId !== undefined && !nonEmpty(e.productId))
      || (e.reviewedAt !== undefined && !isIsoDate(e.reviewedAt)) || (e.capturedAt !== undefined && !isIsoDate(e.capturedAt))
      || (!isIsoDate(e.reviewedAt) && !isIsoDate(e.capturedAt))
      || !nonEmpty(e.extractionMethod) || !nonEmpty(e.extractionSchema)
      || !designRuleEvidenceStatuses.includes(e.evidenceStatus as never)) {
      throw new Error(`Invalid design rule provenance: ${ruleId}`);
    }
  }
  if (new Set(value.map((e) => (e as Record<string, unknown>).source)).size < 2) {
    throw new Error(`Design rule provenance requires two independent sources: ${ruleId}`);
  }
};

const normativeDigest = (rule: Record<string, unknown>) =>
  createHash("sha256").update(JSON.stringify(normativeRuleKeys.map((k) => [k, rule[k]]))).digest("hex");

const validateRule = (value: unknown, family: DesignRuleFamily): DesignRule => {
  if (!isRecord(value) || !hasOnlyKeys(value, ruleKeys)) throw new Error("Invalid design rule contract: unknown");
  const idLabel = nonEmpty(value.id) ? value.id : "unknown";
  if (value.schemaVersion !== "1.1" || typeof value.version !== "string" || !semanticVersionPattern.test(value.version)
    || value.family !== family || !nonEmpty(value.id) || !stableRuleIds.has(value.id)
    || !value.id.startsWith(family === "signature-move" ? "signature." : `${family}.`)
    || !nonEmpty(value.name) || !nonEmpty(value.intent) || !arrayFields.every((f) => isNonEmptyStringArray(value[f]))) {
    if (typeof value.version === "string" && !semanticVersionPattern.test(value.version)) throw new Error(`Invalid design rule semantic version: ${idLabel}`);
    if (nonEmpty(value.id) && !stableRuleIds.has(value.id)) throw new Error(`Unknown stable design rule id: ${value.id}`);
    throw new Error(`Invalid design rule contract: ${idLabel}`);
  }
  validateProvenance(value.provenance, value.id);
  const rule = value as DesignRule;
  if (!rule.recipeIds.every((id) => id === "*" || frontendRecipeIds.includes(id))) throw new Error(`Unknown recipe id in design rule ${rule.id}`);
  return rule;
};

const validateLoadedRules = (rules: DesignRule[]) => {
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new Error(`Duplicate design rule id: ${rule.id}`);
    seen.add(rule.id);
    const expected = designRuleNormativeBaselines[rule.id as DesignRuleId];
    if (expected && expected.digest !== normativeDigest(rule)) {
      if (expected.version === rule.version) throw new Error(`Normative change to ${rule.id} requires an explicit semantic version change`);
      if (new Set(rule.provenance.map(({ productId }) => productId).filter(nonEmpty)).size < 2) {
        throw new Error(`Normative change to ${rule.id} requires evidence from two independent products`);
      }
    }
  }
  if (rules.length !== designRuleIds.length || designRuleIds.some((id) => !seen.has(id))) {
    throw new Error("Design rule library must contain exactly the 18 stable rule identifiers");
  }
  return rules;
};

const parseRuleFile = (value: unknown, family: DesignRuleFamily, file: string): DesignRule[] => {
  if (!isRecord(value) || !hasOnlyKeys(value, ["schemaVersion", "family", "rules"]) || value.schemaVersion !== "1.0" || value.family !== family || !Array.isArray(value.rules)) {
    throw new Error(`Invalid design rule file: ${file}`);
  }
  return value.rules.map((rule) => validateRule(rule, family));
};

const validateIndex = (value: unknown): DesignRuleIndex => {
  if (!isRecord(value) || value.schemaVersion !== "1.0" || !isRecord(value.files) || !hasOnlyKeys(value, ["schemaVersion", "files"])) {
    throw new Error("Invalid design rule index");
  }
  const filesRecord = value.files;
  const declared = Object.keys(filesRecord);
  if (declared.length !== families.length || declared.some((f, i) => f !== families[i])) {
    throw new Error("Design rule index must declare all six families in order");
  }
  const files = families.map((f) => filesRecord[f]);
  if (!files.every(nonEmpty) || new Set(files).size !== files.length) {
    throw new Error("Design rule index must declare one unique file for each ordered family");
  }
  return value as DesignRuleIndex;
};

const defaultRulesRoot = () => path.join(defaultDomainsRoot, "frontend", "rules");

export const loadDesignRuleLibrary = async (rulesRoot = defaultRulesRoot()): Promise<DesignRuleLibrary> => {
  const root = path.resolve(rulesRoot);
  const index = validateIndex(JSON.parse(await readFile(resolveRulePath(root, "index.json"), "utf8")));
  const groups = await Promise.all(families.map(async (family) => {
    const file = index.files[family];
    if (!nonEmpty(file)) throw new Error(`Missing design rule file for ${family}`);
    return parseRuleFile(JSON.parse(await readFile(resolveRulePath(root, file), "utf8")), family, file);
  }));
  return { index, rules: validateLoadedRules(groups.flat()) };
};

let defaultLibraryCache: DesignRuleLibrary | undefined;

export const loadDesignRuleLibrarySync = (rulesRoot = defaultRulesRoot()): DesignRuleLibrary => {
  const root = path.resolve(rulesRoot);
  const defaultRoot = path.resolve(defaultRulesRoot());
  if (root === defaultRoot && defaultLibraryCache) return defaultLibraryCache;
  const index = validateIndex(JSON.parse(readFileSync(resolveRulePath(root, "index.json"), "utf8")));
  const rules = validateLoadedRules(families.flatMap((family) => {
    const file = index.files[family];
    if (!nonEmpty(file)) throw new Error(`Missing design rule file for ${family}`);
    return parseRuleFile(JSON.parse(readFileSync(resolveRulePath(root, file), "utf8")), family, file);
  }));
  const library = { index, rules };
  if (root === defaultRoot) defaultLibraryCache = library;
  return library;
};

export const selectDesignRules = (library: DesignRuleLibrary, input: { recipeId: string; families?: readonly DesignRuleFamily[] }) => {
  if (!frontendRecipeIds.includes(input.recipeId)) throw new Error(`Unknown frontend recipe: ${input.recipeId}`);
  const requested = [...(input.families ?? families)];
  if (requested.length !== families.length || requested.some((f, i) => f !== families[i])) {
    throw new Error("Rule selection must choose exactly one rule from each ordered family");
  }
  return requested.map((family) => {
    const compatible = library.rules.filter((c) => c.family === family && (c.recipeIds.includes(input.recipeId) || c.recipeIds.includes("*")));
    const rule = compatible.find((c) => c.recipeIds.includes(input.recipeId)) ?? compatible[0];
    if (!rule) throw new Error(`No compatible ${family} rule for recipe ${input.recipeId}`);
    return rule;
  });
};

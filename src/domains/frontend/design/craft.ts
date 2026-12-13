import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { defaultDomainsRoot } from "../../../paths.ts";
import { assertContainedPath, hasOnlyKeys, isRecord, nonEmpty } from "./validate-utils.ts";

export const craftReferenceKindsV10 = ["type-pairing", "palette-recipe", "macrostructure", "component-cookbook"] as const;
export const craftReferenceKinds = [...craftReferenceKindsV10, "theme"] as const;

export type CraftReferenceKind = (typeof craftReferenceKinds)[number];
export type CraftReferenceKindV10 = (typeof craftReferenceKindsV10)[number];
export type CraftCatalogSchemaVersion = "1.0" | "1.1";

export const craftReferenceKindsFor = (schemaVersion: CraftCatalogSchemaVersion) =>
  schemaVersion === "1.1" ? craftReferenceKinds : craftReferenceKindsV10;

export type CraftEvidenceEntry = { statement: string; source?: string };
export type CraftEvidenceLadder = Record<"observed" | "inferred" | "assumed" | "unknown", CraftEvidenceEntry[]>;

export type CraftCatalogV10 = {
  schemaVersion: "1.0";
  id: string;
  displayName: string;
  description: string;
  categories: Record<CraftReferenceKindV10, string>;
  provenance: CraftEvidenceLadder;
};

export type CraftCatalogV11 = {
  schemaVersion: "1.1";
  id: string;
  displayName: string;
  description: string;
  categories: Record<CraftReferenceKind, string>;
  provenance: CraftEvidenceLadder;
};

export type CraftCatalog = CraftCatalogV10 | CraftCatalogV11;
export type LoadedCraftCatalog = {
  catalog: CraftCatalog;
  references: Array<{ kind: CraftReferenceKind; path: string; file: string }>;
};

const catalogKeys = ["schemaVersion", "id", "displayName", "description", "categories", "provenance"] as const;
const evidenceLadderKeys = ["observed", "inferred", "assumed", "unknown"] as const;
const markdownReferencePathPattern = /^[a-z0-9][a-z0-9._-]*\.md$/;
const ruleContractKeys = new Set(["family", "ruleIds", "selectedRuleIds", "recipeIds", "constraints", "verification"]);

export const validateCraftEvidenceEntry = (value: unknown, at: string): CraftEvidenceEntry => {
  if (!isRecord(value) || !hasOnlyKeys(value, ["statement", "source"])) throw new Error(`Invalid craft evidence entry: ${at}`);
  if (!nonEmpty(value.statement)) throw new Error(`Craft evidence entry requires a non-empty statement: ${at}`);
  if (value.source !== undefined && !nonEmpty(value.source)) throw new Error(`Craft evidence entry source must be a non-empty string: ${at}`);
  return value as CraftEvidenceEntry;
};

export const validateCraftEvidenceLadder = (value: unknown, at: string): CraftEvidenceLadder => {
  if (!isRecord(value) || !hasOnlyKeys(value, evidenceLadderKeys)) {
    throw new Error(`Craft provenance must be the observed/inferred/assumed/unknown evidence ladder: ${at}`);
  }
  const ladder = {} as CraftEvidenceLadder;
  for (const key of evidenceLadderKeys) {
    const entries = value[key];
    if (!Array.isArray(entries)) throw new Error(`Craft evidence ladder requires an array for ${key}: ${at}`);
    ladder[key] = entries.map((entry, i) => validateCraftEvidenceEntry(entry, `${at}.${key}[${i}]`));
  }
  return ladder;
};

export const validateCraftCatalog = (value: unknown, at = "craft catalog"): CraftCatalog => {
  if (!isRecord(value)) throw new Error(`Invalid craft catalog: ${at}`);
  const forbidden = Object.keys(value).find((k) => ruleContractKeys.has(k));
  if (forbidden) throw new Error(`Craft catalog must not carry rule-contract fields (${forbidden}): ${at}`);
  if (!hasOnlyKeys(value, catalogKeys)) throw new Error(`Invalid craft catalog contract: ${at}`);
  const schemaVersion = value.schemaVersion as CraftCatalogSchemaVersion;
  if (schemaVersion !== "1.0" && schemaVersion !== "1.1") throw new Error(`Craft catalog schemaVersion must be 1.0 or 1.1: ${at}`);
  for (const field of ["id", "displayName", "description"] as const) {
    if (!nonEmpty(value[field])) throw new Error(`Craft catalog requires a non-empty ${field}: ${at}`);
  }
  const expectedKinds = craftReferenceKindsFor(schemaVersion);
  if (!isRecord(value.categories) || !hasOnlyKeys(value.categories, expectedKinds)) {
    throw new Error(`Craft catalog schemaVersion ${schemaVersion} must declare exactly the ${expectedKinds.length} reference kinds: ${at}`);
  }
  const categories = value.categories as Record<string, string>;
  for (const kind of expectedKinds) {
    if (typeof categories[kind] !== "string" || !markdownReferencePathPattern.test(categories[kind])) {
      throw new Error(`Craft catalog ${kind} must name a safe markdown reference file: ${at}`);
    }
  }
  if (new Set(Object.values(categories)).size !== expectedKinds.length) {
    throw new Error(`Craft catalog must map each kind to a unique reference file: ${at}`);
  }
  return {
    schemaVersion,
    id: value.id as string,
    displayName: value.displayName as string,
    description: value.description as string,
    categories: Object.fromEntries(expectedKinds.map((k) => [k, categories[k]])) as CraftCatalog["categories"],
    provenance: validateCraftEvidenceLadder(value.provenance, `${at}.provenance`),
  } as CraftCatalog;
};

const resolveContainedPath = (root: string, rel: string, label: string) => {
  if (!markdownReferencePathPattern.test(rel)) throw new Error(`${label} is not a safe markdown reference path: ${rel}`);
  return assertContainedPath(root, rel, `${label} escapes its craft root: ${rel}`);
};

export const validateCraftMarkdownProvenance = (markdown: string, file: string) => {
  const lines = markdown.split("\n").map((l) => l.trimEnd());
  const provIdx = lines.indexOf("## Provenance");
  if (provIdx === -1) throw new Error(`Craft reference ${file} must include a ## Provenance section`);
  const sections = ["### Observed", "### Inferred", "### Assumed", "### Unknown"] as const;
  const indices = sections.map((s) => lines.indexOf(s, provIdx + 1));
  for (let i = 0; i < sections.length; i += 1) {
    if (indices[i] === -1) throw new Error(`Craft reference ${file} must include a ${sections[i]} provenance section`);
    const next = i + 1 < sections.length ? indices[i + 1] : lines.length;
    if (!lines.slice(indices[i] + 1, next).some((l) => l.trim() !== "" && !l.startsWith("#"))) {
      throw new Error(`Craft reference ${file} must record at least one evidence entry under ${sections[i]}`);
    }
  }
};

const defaultCraftRoot = () => path.join(defaultDomainsRoot, "frontend", "craft");

export const loadCraftCatalog = async (craftRoot = defaultCraftRoot()): Promise<LoadedCraftCatalog> => {
  const root = path.resolve(craftRoot);
  const catalog = validateCraftCatalog(JSON.parse(await readFile(path.join(root, "craft-catalog.json"), "utf8")));
  const references = await Promise.all(craftReferenceKindsFor(catalog.schemaVersion).map(async (kind) => {
    const file = (catalog.categories as Record<string, string>)[kind];
    const refPath = resolveContainedPath(root, file, `craft ${kind}`);
    validateCraftMarkdownProvenance(await readFile(refPath, "utf8"), file);
    return { kind, path: refPath, file };
  }));
  return { catalog, references };
};

let defaultCatalogCache: LoadedCraftCatalog | undefined;

export const loadCraftCatalogSync = (craftRoot = defaultCraftRoot()): LoadedCraftCatalog => {
  const root = path.resolve(craftRoot);
  const defaultRoot = path.resolve(defaultCraftRoot());
  if (root === defaultRoot && defaultCatalogCache) return defaultCatalogCache;
  const catalog = validateCraftCatalog(JSON.parse(readFileSync(path.join(root, "craft-catalog.json"), "utf8")));
  const references = craftReferenceKindsFor(catalog.schemaVersion).map((kind) => {
    const file = (catalog.categories as Record<string, string>)[kind];
    const refPath = resolveContainedPath(root, file, `craft ${kind}`);
    validateCraftMarkdownProvenance(readFileSync(refPath, "utf8"), file);
    return { kind, path: refPath, file };
  });
  const loaded = { catalog, references };
  if (root === defaultRoot) defaultCatalogCache = loaded;
  return loaded;
};

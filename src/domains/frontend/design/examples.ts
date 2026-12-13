import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { defaultDomainsRoot } from "../../../paths.ts";
import { frontendRecipeIds } from "./catalog.ts";
import { loadDesignRuleLibrary } from "./library.ts";
import { designRuleFamilies } from "./library-types.ts";
import type { ExampleScene, LoadedRecipeExamplePack, RecipeExamplePack } from "./example-types.ts";
import { assertContainedPath, hasOnlyKeys, isRecord, isStringArray, nonEmpty } from "./validate-utils.ts";

export const defaultExamplesRoot = path.join(defaultDomainsRoot, "frontend", "examples");

const safeContained = async (root: string, relativePath: string, label: string, requireRegularFile = false) => {
  const resolved = assertContainedPath(root, relativePath, `${label} escapes example pack: ${relativePath}`);
  const relative = path.relative(root, resolved);
  if (relative === "" || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) throw new Error(`${label} escaped example pack.`);
  let current = root;
  for (const component of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    if ((await lstat(current).catch(() => undefined))?.isSymbolicLink()) {
      throw new Error(`${label} contains a symlink component: ${path.relative(root, current)}`);
    }
  }
  if (requireRegularFile && !(await lstat(resolved).catch(() => undefined))?.isFile()) {
    throw new Error(`${label} must be a regular file: ${relativePath}`);
  }
  return resolved;
};

const expectedExampleAsset = (sceneId: string) => `assets/${sceneId}.svg`;

export const resolveExampleAssetPath = async (packRoot: string, scene: Pick<ExampleScene, "id" | "asset">, requireRegularFile = false) => {
  const expected = expectedExampleAsset(scene.id);
  if (scene.asset !== expected) throw new Error(`Example scene asset must match ${expected}`);
  return safeContained(packRoot, scene.asset, "Recipe example asset", requireRegularFile);
};

const explanationStopWords = new Set([
  "good", "bad", "the", "and", "a", "an", "of", "as", "to", "with", "from", "its", "their", "this", "that",
  "keep", "keeps", "preserving", "preserve", "through", "visible", "into", "one", "primary", "generic",
  "states", "state", "mobile", "desktop", "composition", "hierarchy", "roles", "recovery", "action",
  "product", "object", "meaning", "sequence", "context", "evidence", "source", "current", "same",
]);
const contentTokens = (value: string) =>
  new Set(value.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2 && !explanationStopWords.has(t)));

const explanationTopics = [/good.*(?:hierarchy|composition).*bad/i, /good.*(?:state|recovery|semantic).*bad/i, /good.*(?:mobile|responsive|recompos).*bad/i] as const;
const requiredSceneKeys = [
  "good:desktop:success", "bad:desktop:success", "good:mobile:success", "bad:mobile:success",
  "good:mobile:loading", "bad:mobile:loading", "good:mobile:empty", "bad:mobile:empty", "good:mobile:error", "bad:mobile:error",
] as const;
const sceneKeys = ["id", "quality", "viewport", "state", "title", "primaryAction", "blocks", "appliedRuleIds", "violatedRuleIds", "asset"] as const;

const scenarios: Record<string, { scenario: string; object: string; action: string; labels?: string[] }> = {
  "operational-command-center": { scenario: "Incident queue with stale and assigned states", object: "incident", action: "Triage incident" },
  "consumer-discovery": { scenario: "Saved reading catalogue with filters", object: "title", action: "Save title" },
  "developer-tool": { scenario: "Repository run diagnostics", object: "run", action: "Inspect failure", labels: ["Run command", "Failed step", "Log evidence", "Retry run"] },
  "editorial-content": { scenario: "Sourced implementation guide", object: "section", action: "Continue reading", labels: ["Current section", "Guide navigation", "Source context"] },
  "marketing-landing": { scenario: "Product capability explanation with supplied proof slot", object: "capability", action: "Request access" },
  "saas-workspace": { scenario: "Team project task list with permissions", object: "task", action: "Update status" },
  "e-commerce": { scenario: "Product comparison with availability and fulfillment", object: "product", action: "Add to cart", labels: ["Selected variant", "Available", "Price and cart summary"] },
  "mobile-consumer-app": { scenario: "Daily habit check-in with offline recovery", object: "check-in", action: "Mark complete" },
};

const validateScene = (value: unknown, recipeId: string, rulesById: Map<string, { family: string; recipeIds: string[] }>): ExampleScene => {
  if (!isRecord(value) || !hasOnlyKeys(value, sceneKeys)) throw new Error(`Invalid recipe example scene: ${recipeId}`);
  const blocksValid = Array.isArray(value.blocks) && value.blocks.length > 0 && value.blocks.every((b) =>
    isRecord(b) && hasOnlyKeys(b, ["kind", "label", "emphasis"])
    && ["heading", "copy", "action", "list", "media", "status"].includes(String(b.kind))
    && nonEmpty(b.label) && [1, 2, 3].includes(Number(b.emphasis)));
  if (!nonEmpty(value.id) || !/^[a-z0-9-]+$/.test(value.id)
    || !["good", "bad"].includes(String(value.quality))
    || !["desktop", "mobile"].includes(String(value.viewport))
    || !["success", "loading", "empty", "error"].includes(String(value.state))
    || !nonEmpty(value.title) || !nonEmpty(value.primaryAction) || !blocksValid
    || !isStringArray(value.appliedRuleIds, true) || !isStringArray(value.violatedRuleIds, true)
    || !nonEmpty(value.asset)) throw new Error(`Invalid recipe example scene: ${recipeId}`);
  if (value.asset !== expectedExampleAsset(value.id)) throw new Error(`Example scene asset must match ${expectedExampleAsset(value.id)}`);

  const scene = value as unknown as ExampleScene;
  const allRuleIds = [...scene.appliedRuleIds, ...scene.violatedRuleIds];
  if (new Set(allRuleIds).size !== allRuleIds.length) throw new Error(`Duplicate design rule reference in ${recipeId}/${scene.id}`);
  if (allRuleIds.some((id) => !rulesById.has(id))) throw new Error(`Unknown design rule id in ${recipeId}`);
  const incompatible = allRuleIds.find((id) => {
    const rule = rulesById.get(id)!;
    return !rule.recipeIds.includes("*") && !rule.recipeIds.includes(recipeId);
  });
  if (incompatible) throw new Error(`Incompatible design rule reference in ${recipeId}/${scene.id}: ${incompatible}`);
  if (scene.quality === "good") {
    const families = new Set(scene.appliedRuleIds.map((id) => rulesById.get(id)?.family));
    if (scene.appliedRuleIds.length !== designRuleFamilies.length || families.size !== designRuleFamilies.length || scene.violatedRuleIds.length !== 0) {
      throw new Error(`Good example scene must apply one compatible rule from every family: ${recipeId}/${scene.id}`);
    }
  } else if (new Set(scene.violatedRuleIds).size < 3) {
    throw new Error(`Bad example scene must violate at least three rules: ${recipeId}/${scene.id}`);
  }
  return scene;
};

const validatePack = (value: unknown, recipeId: string, rulesById: Map<string, { family: string; recipeIds: string[] }>): RecipeExamplePack => {
  const diff = isRecord(value) && isStringArray(value.differenceExplanation, true) ? value.differenceExplanation : undefined;
  if (!isRecord(value) || !hasOnlyKeys(value, ["schemaVersion", "recipeId", "productScenario", "differenceExplanation", "scenes"])
    || value.schemaVersion !== "1.0" || value.recipeId !== recipeId || value.productScenario !== scenarios[recipeId]?.scenario
    || !diff || diff.length < 3 || !Array.isArray(value.scenes) || value.scenes.length !== 10) {
    throw new Error(`Invalid recipe example pack: ${recipeId}`);
  }
  if (!explanationTopics.every((t) => diff.some((e) => t.test(e)))) {
    throw new Error(`Recipe example pack must explain hierarchy, state recovery, and mobile relationships: ${recipeId}`);
  }
  const sceneIds = new Set<string>();
  for (const raw of value.scenes) {
    if (isRecord(raw) && typeof raw.id === "string") {
      if (sceneIds.has(raw.id)) throw new Error(`Duplicate example scene id in ${recipeId}: ${raw.id}`);
      sceneIds.add(raw.id);
    }
  }
  const scenes = value.scenes.map((s) => validateScene(s, recipeId, rulesById));
  const sceneTokens = contentTokens(scenes.flatMap((s) => [s.title, s.primaryAction, ...s.blocks.map(({ label }) => label)]).join(" "));
  if (diff.filter((e) => [...contentTokens(e)].some((t) => sceneTokens.has(t))).length < 2) {
    throw new Error(`Recipe example pack relationship explanation must refer to supplied scene material: ${recipeId}`);
  }
  const combos = scenes.map((s) => `${s.quality}:${s.viewport}:${s.state}`);
  if (new Set(combos).size !== 10 || requiredSceneKeys.some((k) => !combos.includes(k))) {
    throw new Error(`Invalid recipe example pack state matrix: ${recipeId}`);
  }
  const allowedLabels = new Set([
    scenarios[recipeId].object, scenarios[recipeId].action, ...(scenarios[recipeId].labels ?? []),
    "Loading", "Nothing here yet", "Try again", "Unavailable", "Permission required", "Offline",
  ]);
  if (scenes.some((s) => [s.title, s.primaryAction, ...s.blocks.map(({ label }) => label)].some((l) => !allowedLabels.has(l)))) {
    throw new Error(`Recipe example pack contains non-neutral scene copy: ${recipeId}`);
  }
  return { ...(value as unknown as RecipeExamplePack), scenes };
};

export const loadRecipeExamplePacks = async (
  examplesRoot = defaultExamplesRoot,
  options: { requireAssets?: boolean } = {},
): Promise<LoadedRecipeExamplePack[]> => {
  const requestedRoot = path.resolve(examplesRoot);
  const rootInfo = await lstat(requestedRoot).catch(() => undefined);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Recipe examples root must be a real directory.");
  const root = await realpath(requestedRoot);
  const rulesById = new Map((await loadDesignRuleLibrary()).rules.map((r) => [r.id, r]));
  const requireAssets = options.requireAssets !== false;
  return Promise.all(frontendRecipeIds.map(async (recipeId) => {
    const packRoot = await safeContained(root, recipeId, "Recipe example directory");
    if (!(await lstat(packRoot).catch(() => undefined))?.isDirectory()) throw new Error(`Recipe example directory must be a directory: ${recipeId}`);
    const sourcePath = await safeContained(packRoot, "example.json", "Recipe example source", true);
    const pack = validatePack(JSON.parse(await readFile(sourcePath, "utf8")), recipeId, rulesById);
    const scenes = await Promise.all(pack.scenes.map(async (scene) => ({
      ...scene, assetPath: await resolveExampleAssetPath(packRoot, scene, requireAssets),
    })));
    return { ...pack, sourcePath, scenes };
  }));
};

import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { readDomainPackManifest, validateDomainPackManifest } from "../domains/registry.ts";
import { frontendRecipeIds } from "../domains/frontend/design/catalog.ts";
import { loadFrontendRecipes } from "../domains/frontend/design/index.ts";
import { loadDesignRuleLibrary } from "../domains/frontend/design/library.ts";
import { loadCraftCatalog, craftReferenceKindsFor } from "../domains/frontend/design/craft.ts";
import { craftBundleSources, defaultCraftRoot } from "./craft-bundle.ts";
import { designRuleFamilies, designRuleIds } from "../domains/frontend/design/library-types.ts";
import { loadRecipeExamplePacks } from "../domains/frontend/design/examples.ts";
import { renderExamplePlate } from "../domains/frontend/design/example-renderer.ts";
import {
  loadFrontendEvalSuite, summarizeFrontendVariance, validateFrontendEvalSuite, validateFrontendTaskEvidence,
  type FrontendEvalSuite, type FrontendTaskEvidence, type FrontendTaskEvidenceReport, type FrontendVarianceSummary,
} from "../evals/frontend.ts";
import { validateCapabilityRecord, type ModelCapabilityRecord } from "../evals/visual/calibration.ts";
import { canonicalJson, type VisualBlindReviewMapping, type VisualBlindReviewPackage } from "../evals/visual/review.ts";
import { aggregateVisualBenchmark } from "../evals/visual/metrics.ts";
import { visualBenchmarkExecutionFailureReason } from "../evals/visual/operational.ts";
import { loadVisualBenchmarkSuite, validateVisualBenchmarkSuite } from "../evals/visual/suite.ts";
import { validateVisualBenchmarkPlan, validateVisualCandidates } from "../evals/visual/runner.ts";
import type {
  VisualBenchmarkPlan, VisualBenchmarkPlanEntry, VisualBenchmarkReport, VisualBenchmarkRunResult,
  VisualCapabilityCandidate, VisualBenchmarkSuite, VisualHumanReview,
} from "../evals/visual/types.ts";
import { defaultDomainsRoot, defaultFrontendEvalSuitePath, packageRoot } from "../paths.ts";

export const frontendReleaseVersion = "0.6.0" as const;

const pkgRoot = path.resolve(packageRoot);
const frontendRoot = path.join(defaultDomainsRoot, "frontend");
const renderedExt = /\.(png|jpe?g|webp)$/i;
const sha256 = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
const canonicalDigest = (v: unknown) => sha256(new TextEncoder().encode(canonicalJson(v)));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const exactKeys = (v: Record<string, unknown>, keys: readonly string[]) => {
  const a = Object.keys(v).sort(), e = [...keys].sort();
  return a.length === e.length && a.every((k, i) => k === e[i]);
};
const strArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim().length > 0);
const sameArr = (a: unknown, b: readonly string[]) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);
const contained = (root: string, cand: string) => cand === root || cand.startsWith(`${root}${path.sep}`);
const resolveContained = (root: string, rel: string, label: string) => {
  if (path.isAbsolute(rel) || rel.replaceAll("\\", "/").split("/").includes("..")) throw new Error(`${label} is not a safe relative path: ${rel}`);
  const resolved = path.resolve(root, rel);
  if (!contained(path.resolve(root), resolved)) throw new Error(`${label} escapes its root: ${rel}`);
  return resolved;
};
const readJson = async <T>(file: string): Promise<T> => JSON.parse(await readFile(file, "utf8")) as T;
const unique = (vals: string[]) => [...new Set(vals.filter((v) => v.trim()))].sort((a, b) => a.localeCompare(b));
const isVisualIssue = (s: string) => /visual|review|screenshot|benchmark|mapping|human|candidate|capability/i.test(s);
const isBaselineIssue = (s: string) => /baseline|task evidence|variance|assertion|repetition/i.test(s);
const countShots = (results: VisualBenchmarkRunResult[]) =>
  results.reduce((n, r) => n + (Array.isArray(r.artifactPaths) ? r.artifactPaths.filter((a) => renderedExt.test(a)).length : 0), 0);
const pushChecks = (target: string[], checks: Array<[boolean, string]>) => { for (const [cond, msg] of checks) if (cond) target.push(msg); };

export type ReleaseArtifactFile = { path: string; role: string; bytes: number; sha256: string };
export type FrontendReleaseRuleContract = { families: string[]; ruleCount: number; recipeCount: number; examplePackCount: number; exampleSceneCount: number; assetCount: number };
export type FrontendReleaseArtifactReport = {
  schemaVersion: "1.0"; releaseVersion: string; packageVersion: string;
  domain: { id: string; version: string; releaseVersion: string }; ruleContract: FrontendReleaseRuleContract;
  visualBenchmarkDigest?: string; frontendEvalSuiteDigest?: string; files: ReleaseArtifactFile[]; issues: string[]; ok: boolean;
};
type FrontendReleaseManifest = {
  schemaVersion: "1.0"; releaseVersion: string; domainId: string; domainApiVersion: string;
  ruleContract: FrontendReleaseRuleContract & { ruleIds: string[]; recipeIds: string[] }; publishedArtifacts: Record<string, unknown>;
};

const expRC = {
  families: [...designRuleFamilies], ruleIds: [...designRuleIds], ruleCount: designRuleIds.length,
  recipeIds: [...frontendRecipeIds], recipeCount: frontendRecipeIds.length,
  examplePackCount: frontendRecipeIds.length, exampleSceneCount: frontendRecipeIds.length * 10, assetCount: frontendRecipeIds.length * 10,
} as const;
const expPubRoles = ["domainManifest", "ruleIndex", "ruleFiles", "recipes", "examples", "visualBenchmarkSuite", "frontendEvalSuite"] as const;
const expPubArtifacts = {
  domainManifest: "domains/frontend/domain.manifest.json",
  ruleIndex: "domains/frontend/rules/index.json",
  ruleFiles: ["typography", "layout", "responsive", "color", "state", "signature-move"].map((f) => `domains/frontend/rules/${f}.json`),
  recipes: frontendRecipeIds.map((id) => `domains/frontend/recipes/${id}.json`),
  examples: frontendRecipeIds.map((id) => `domains/frontend/examples/${id}/example.json`),
  visualBenchmarkSuite: "evals/frontend/visual-benchmark/suite.json",
  frontendEvalSuite: "evals/frontend/suite.json",
} as const;

const addReleaseFile = async (files: Map<string, ReleaseArtifactFile>, issues: string[], file: string, role: string, root = pkgRoot) => {
  const resolved = path.resolve(file);
  try {
    const info = await lstat(resolved);
    if (!info.isFile() || info.isSymbolicLink() || info.size === 0) { issues.push(`${role} is not a non-empty regular file: ${resolved}`); return; }
    const [cRoot, cFile] = await Promise.all([realpath(root), realpath(resolved)]);
    if (!contained(cRoot, cFile)) { issues.push(`${role} escapes its package root: ${resolved}`); return; }
    if (!files.has(cFile)) {
      const bytes = await readFile(resolved);
      files.set(cFile, { path: path.relative(pkgRoot, resolved).replaceAll(path.sep, "/"), role, bytes: bytes.byteLength, sha256: sha256(bytes) });
    }
  } catch { issues.push(`${role} is missing: ${resolved}`); }
};

const validateReleaseManifestShape = (v: unknown): v is FrontendReleaseManifest => {
  if (!isRecord(v) || !exactKeys(v, ["schemaVersion", "releaseVersion", "domainId", "domainApiVersion", "ruleContract", "publishedArtifacts"])
    || v.schemaVersion !== "1.0" || typeof v.releaseVersion !== "string" || typeof v.domainId !== "string" || typeof v.domainApiVersion !== "string"
    || !isRecord(v.ruleContract) || !isRecord(v.publishedArtifacts)) return false;
  const c = v.ruleContract, p = v.publishedArtifacts;
  return exactKeys(c, ["families", "ruleIds", "ruleCount", "recipeIds", "recipeCount", "examplePackCount", "exampleSceneCount", "assetCount"])
    && strArr(c.families) && strArr(c.ruleIds) && strArr(c.recipeIds)
    && (["ruleCount", "recipeCount", "examplePackCount", "exampleSceneCount", "assetCount"] as const).every((k) => Number.isInteger(c[k]))
    && exactKeys(p, expPubRoles) && typeof p.domainManifest === "string" && typeof p.ruleIndex === "string"
    && strArr(p.ruleFiles) && p.ruleFiles.length === 6 && strArr(p.recipes) && p.recipes.length === 8
    && strArr(p.examples) && p.examples.length === 8 && typeof p.visualBenchmarkSuite === "string" && typeof p.frontendEvalSuite === "string";
};

const addArtifactMap = async (
  entries: Record<string, unknown>, files: Map<string, ReleaseArtifactFile>, issues: string[],
  opts: { prefix: string; rootFor: (k: string) => string; rejectEmpty?: boolean },
) => {
  for (const [key, value] of Object.entries(entries)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item !== "string" || !item.trim()) { if (opts.rejectEmpty) issues.push(`${opts.prefix} ${key} must contain non-empty paths`); continue; }
      try { await addReleaseFile(files, issues, resolveContained(opts.rootFor(key), item, `${opts.prefix} ${key}`), `${opts.prefix} ${key}`); }
      catch (e) { issues.push(errMsg(e)); }
    }
  }
};

export const validateFrontendReleaseArtifacts = async (): Promise<FrontendReleaseArtifactReport> => {
  const issues: string[] = [], files = new Map<string, ReleaseArtifactFile>();
  const runSection = async (prefix: string, fn: () => Promise<void>) => { try { await fn(); } catch (e) { issues.push(`${prefix}: ${errMsg(e)}`); } };
  let packageVersion = "", domainId = "frontend", domainVersion = "", domainReleaseVersion = "";
  let releaseManifest: FrontendReleaseManifest | undefined;
  let ruleCount = 0, recipeCount = 0, examplePackCount = 0, exampleSceneCount = 0, assetCount = 0;
  let visualBenchmarkDigest = "", frontendEvalSuiteDigest = "";

  try {
    const pkg = await readJson<{ version?: unknown }>(path.join(pkgRoot, "package.json"));
    packageVersion = typeof pkg.version === "string" ? pkg.version : "";
    if (packageVersion !== frontendReleaseVersion) issues.push(`package version must be ${frontendReleaseVersion}; received ${packageVersion || "missing"}`);
  } catch { issues.push("package.json is missing or unreadable"); }
  await addReleaseFile(files, issues, path.join(pkgRoot, "package.json"), "package identity");

  let domainManifest: Record<string, unknown> | undefined;
  await runSection("frontend domain manifest is unavailable", async () => {
    const loaded = await readDomainPackManifest("frontend");
    domainManifest = loaded as unknown as Record<string, unknown>;
    domainId = loaded.id; domainVersion = loaded.version;
    domainReleaseVersion = typeof (loaded as { releaseVersion?: unknown }).releaseVersion === "string" ? (loaded as { releaseVersion: string }).releaseVersion : "";
    issues.push(...validateDomainPackManifest(domainManifest).map((i) => `frontend domain manifest: ${i}`));
    pushChecks(issues, [
      [loaded.schemaVersion !== "1.2", "frontend domain manifest must use schemaVersion 1.2 for the 0.6.0 release identity"],
      [domainReleaseVersion !== frontendReleaseVersion, `frontend domain releaseVersion must be ${frontendReleaseVersion}; received ${domainReleaseVersion || "missing"}`],
    ]);
    await addReleaseFile(files, issues, path.join(frontendRoot, "domain.manifest.json"), "frontend domain manifest");
    if (isRecord(domainManifest.artifacts)) await addArtifactMap(domainManifest.artifacts, files, issues, { prefix: "domain artifact", rootFor: (n) => (n === "evalSuite" ? pkgRoot : frontendRoot) });
  });

  const releaseManifestPath = path.join(frontendRoot, "release.json");
  await runSection("frontend release manifest is unavailable", async () => {
    const raw = await readJson<unknown>(releaseManifestPath);
    if (!validateReleaseManifestShape(raw)) { issues.push("frontend release manifest has an invalid contract"); return; }
    releaseManifest = raw;
    const rc = raw.ruleContract;
    pushChecks(issues, [
      [raw.releaseVersion !== frontendReleaseVersion, "frontend release manifest version does not match 0.6.0"],
      [raw.domainId !== "frontend", "frontend release manifest domainId must be frontend"],
      [raw.domainApiVersion !== domainVersion, "frontend release manifest domain API version does not match the domain manifest"],
      [!sameArr(rc.families, expRC.families), "frontend release manifest family order is not the six-family contract"],
      [!sameArr(rc.ruleIds, expRC.ruleIds), "frontend release manifest rule ids do not match the stable corpus"],
      [rc.ruleCount !== expRC.ruleCount, "frontend release manifest rule count is not 18"],
      [!sameArr(rc.recipeIds, expRC.recipeIds), "frontend release manifest recipe ids do not match the frozen eight recipes"],
      [!exactKeys(raw.publishedArtifacts, expPubRoles), "frontend release manifest published artifact roles are incomplete or unknown"],
    ]);
    for (const f of ["ruleCount", "recipeCount", "examplePackCount", "exampleSceneCount", "assetCount"] as const) {
      if (rc[f] !== expRC[f]) issues.push(`frontend release manifest ${f} is ${String(rc[f])}; expected ${String(expRC[f])}`);
    }
    for (const role of expPubRoles) {
      const exp = expPubArtifacts[role] as string | readonly string[], act = raw.publishedArtifacts[role];
      if (Array.isArray(exp) ? !sameArr(act, exp) : act !== exp) issues.push(`frontend release manifest ${role} does not match the canonical published references`);
    }
    await addReleaseFile(files, issues, releaseManifestPath, "frontend release manifest");
    await addArtifactMap(raw.publishedArtifacts, files, issues, { prefix: "published artifact", rootFor: () => pkgRoot, rejectEmpty: true });
  });
  if (domainManifest && isRecord(domainManifest.artifacts) && domainManifest.artifacts.releaseManifest !== "release.json") {
    issues.push("frontend domain manifest must publish release.json as releaseManifest");
  }

  await runSection("frontend rule corpus is invalid", async () => {
    const library = await loadDesignRuleLibrary();
    ruleCount = library.rules.length;
    pushChecks(issues, [
      [ruleCount !== expRC.ruleCount, `frontend rule corpus contains ${ruleCount} rules; expected 18`],
      [!sameArr([...new Set(library.rules.map((r) => r.family))], expRC.families), "frontend rule corpus does not cover the six families in contract order"],
      [!sameArr(library.rules.map((r) => r.id), expRC.ruleIds), "frontend rule corpus does not match the stable 18-rule contract"],
    ]);
  });

  await runSection("frontend craft corpus is invalid", async () => {
    const { catalog } = await loadCraftCatalog();
    const expKinds = new Set(craftReferenceKindsFor(catalog.schemaVersion)), actKinds = Object.keys(catalog.categories);
    if (actKinds.length !== expKinds.size || actKinds.some((k) => !expKinds.has(k as never))) {
      issues.push(`frontend craft catalog schemaVersion ${catalog.schemaVersion} must declare exactly the ${expKinds.size} reference kinds; received ${actKinds.join(", ")}`);
    }
    for (const { name, sourcePath } of await craftBundleSources(defaultCraftRoot)) {
      const bundledPath = path.join(pkgRoot, "registry/skills/frontend.visual-design-polish/references/craft", name);
      try {
        const [bundled, source] = await Promise.all([readFile(bundledPath), readFile(sourcePath)]);
        if (!bundled.equals(source)) issues.push(`craft ${name} is not bundled byte-identically into the visual-design-polish skill package`);
        else await addReleaseFile(files, issues, bundledPath, "craft bundled reference");
      } catch { issues.push(`craft ${name} bundled copy is missing in the visual-design-polish skill package`); }
    }
  });

  await runSection("frontend recipe definitions are invalid", async () => {
    const recipes = await loadFrontendRecipes();
    recipeCount = recipes.length;
    if (!sameArr(recipes.map((r) => r.id), expRC.recipeIds)) issues.push("frontend recipe definitions do not match the frozen eight-recipe order");
    const recipeKeys = ["schemaVersion", "id", "name", "appropriateWhen", "inappropriateWhen", "domainSignals", "layoutModels", "densityRange", "hierarchyStrategies", "mobileStrategy", "requiredStates", "signatureMovePatterns", "forbiddenDefaults", "validationRules"];
    const recipeEnums: Record<string, Set<string>> = {
      layoutModels: new Set(["grid", "editorial-grid", "structured-list", "split-pane", "table", "timeline"]),
      densityRange: new Set(["compact", "balanced", "spacious", "editorial"]),
      hierarchyStrategies: new Set(["action-first", "data-first", "narrative-first", "exception-first"]),
    };
    for (const recipe of recipes) {
      const v = recipe as unknown as Record<string, unknown>;
      if (!exactKeys(v, recipeKeys) || v.schemaVersion !== "1.0" || typeof v.id !== "string" || typeof v.name !== "string" || !v.name.trim()) {
        issues.push(`frontend recipe definition is structurally invalid: ${String(v.id ?? "unknown")}`); continue;
      }
      for (const f of recipeKeys.slice(3)) if (!strArr(v[f])) issues.push(`frontend recipe ${v.id} has an invalid ${f} array`);
      for (const [f, allowed] of Object.entries(recipeEnums)) if (strArr(v[f]) && v[f].some((e) => !allowed.has(e))) issues.push(`frontend recipe ${v.id} has an unsupported ${f} value`);
      if (strArr(v.requiredStates)) {
        if (new Set(v.requiredStates).size !== v.requiredStates.length) issues.push(`frontend recipe ${v.id} repeats a required state`);
        if (!["loading", "empty", "error"].every((s) => (v.requiredStates as string[]).includes(s))) issues.push(`frontend recipe ${v.id} does not cover the required state contract`);
      }
    }
    if (recipeCount !== expRC.recipeCount) issues.push(`frontend recipe definitions contain ${recipeCount}; expected eight`);
  });

  await runSection("frontend recipe examples are invalid", async () => {
    const packs = await loadRecipeExamplePacks();
    examplePackCount = packs.length;
    const uniqueRecipes = new Set(packs.map((p) => p.recipeId)).size;
    pushChecks(issues, [
      [examplePackCount !== expRC.examplePackCount || uniqueRecipes !== expRC.recipeCount, `frontend examples contain ${examplePackCount} packs for ${uniqueRecipes} recipes; expected eight`],
      [!sameArr(packs.map((p) => p.recipeId), expRC.recipeIds), "frontend examples do not match the frozen eight-recipe order"],
    ]);
    for (const pack of packs) {
      if (pack.scenes.length !== 10) issues.push(`frontend example pack ${pack.recipeId} contains ${pack.scenes.length} scenes; expected 10`);
      await addReleaseFile(files, issues, pack.sourcePath, "recipe example source");
      for (const scene of pack.scenes) {
        exampleSceneCount += 1; assetCount += 1;
        await addReleaseFile(files, issues, scene.assetPath, "recipe example asset");
        try { if ((await readFile(scene.assetPath, "utf8")) !== renderExamplePlate(scene)) issues.push(`recipe example asset is not deterministic: ${pack.recipeId}/${scene.id}`); }
        catch { issues.push(`recipe example asset cannot be read: ${pack.recipeId}/${scene.id}`); }
      }
    }
    pushChecks(issues, [
      [exampleSceneCount !== expRC.exampleSceneCount, `frontend examples contain ${exampleSceneCount} scenes; expected 80`],
      [assetCount !== expRC.assetCount, `frontend examples contain ${assetCount} assets; expected 80`],
    ]);
  });

  await runSection("visual benchmark suite is invalid", async () => {
    const visualSuitePath = path.join(pkgRoot, "evals/frontend/visual-benchmark/suite.json");
    const visualSuite = await loadVisualBenchmarkSuite(visualSuitePath);
    visualBenchmarkDigest = canonicalDigest(visualSuite);
    issues.push(...validateVisualBenchmarkSuite(visualSuite).map((i) => `visual benchmark suite: ${i}`));
    if (visualSuite.skillRangerVersion !== frontendReleaseVersion) issues.push(`visual benchmark suite must pin SkillRanger ${frontendReleaseVersion}`);
    await addReleaseFile(files, issues, visualSuitePath, "visual benchmark suite");
    for (const b of visualSuite.briefs) await addReleaseFile(files, issues, path.join(path.dirname(visualSuitePath), "briefs", `${b.recipeId}.json`), "visual benchmark brief");
  });

  await runSection("frontend eval suite is invalid", async () => {
    const frontendSuite = await loadFrontendEvalSuite(defaultFrontendEvalSuitePath);
    frontendEvalSuiteDigest = canonicalDigest(frontendSuite);
    issues.push(...validateFrontendEvalSuite(frontendSuite).map((i) => `frontend eval suite: ${i}`));
    await addReleaseFile(files, issues, defaultFrontendEvalSuitePath, "frontend eval suite");
  });

  return {
    schemaVersion: "1.0", releaseVersion: domainReleaseVersion || frontendReleaseVersion, packageVersion,
    domain: { id: domainId, version: domainVersion, releaseVersion: domainReleaseVersion },
    ruleContract: { families: [...expRC.families], ruleCount, recipeCount, examplePackCount, exampleSceneCount, assetCount },
    ...(visualBenchmarkDigest ? { visualBenchmarkDigest } : {}),
    ...(frontendEvalSuiteDigest ? { frontendEvalSuiteDigest } : {}),
    files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)),
    issues: [...new Set(issues)], ok: issues.length === 0 && Boolean(releaseManifest),
  };
};

export type ReleaseEvidenceFile = { path: string; roles: string[]; bytes: number; sha256: string };
export type ReleaseEvidenceFileCollection = { files: ReleaseEvidenceFile[]; issues: string[] };

export const collectReleaseEvidenceFiles = async (entries: Array<{ path: string; role: string }>): Promise<ReleaseEvidenceFileCollection> => {
  const files = new Map<string, ReleaseEvidenceFile>(), issues: string[] = [];
  for (const entry of entries) {
    const resolved = path.resolve(entry.path);
    try {
      const info = await lstat(resolved);
      if (!info.isFile() || info.isSymbolicLink() || info.size === 0) { issues.push(`${entry.role} evidence file is not a non-empty regular file: ${resolved}`); continue; }
      const canonical = await realpath(resolved), existing = files.get(canonical);
      if (existing) { if (!existing.roles.includes(entry.role)) existing.roles.push(entry.role); }
      else { const bytes = await readFile(resolved); files.set(canonical, { path: resolved, roles: [entry.role], bytes: bytes.byteLength, sha256: sha256(bytes) }); }
    } catch { issues.push(`${entry.role} evidence file is missing: ${resolved}`); }
  }
  return { files: [...files.values()].sort((a, b) => a.path.localeCompare(b.path)), issues: [...new Set(issues)] };
};

type ReleaseGate = { verdict: "promotable" | "not-promotable"; blockingReasons: string[] };
export type ReleaseVisualEvidence = {
  suite: VisualBenchmarkSuite; candidates: VisualCapabilityCandidate[]; capabilityRecord: ModelCapabilityRecord;
  aggregateReportPath: string; publicReviewDir: string; plan: VisualBenchmarkPlan;
  results: VisualBenchmarkRunResult[]; reviewPackage: VisualBlindReviewPackage;
  privateMapping: VisualBlindReviewMapping; reviews: VisualHumanReview[]; aggregateReport: VisualBenchmarkReport;
};
export type ReleaseBaselineEvidence = { suite: FrontendEvalSuite; evidence: FrontendTaskEvidence };
export type ReleaseHandoffEvaluationInput = {
  releaseArtifacts: FrontendReleaseArtifactReport; visual?: ReleaseVisualEvidence;
  baseline?: ReleaseBaselineEvidence; sourceIssues?: string[]; evidenceFiles: ReleaseEvidenceFile[];
};
export type ReleaseBaselineGateReport = { suiteName: string; validation: FrontendTaskEvidenceReport; variance: FrontendVarianceSummary };
export type ReleaseHandoff = {
  schemaVersion: "1.0"; releaseVersion: string; packageVersion: string; verdict: "promotable" | "not-promotable"; blockingReasons: string[];
  gates: { artifacts: ReleaseGate & { ruleContract: FrontendReleaseRuleContract }; visual: ReleaseGate & { report?: VisualBenchmarkReport }; baseline: ReleaseGate & { report?: ReleaseBaselineGateReport } };
  evidenceBundle: {
    files: ReleaseEvidenceFile[]; requiredRoles: string[]; missingRoles: string[];
    visual: { runResults: number; screenshots: number; reviewPairs: number; humanReviews: number };
    baseline: { runs: number; artifacts: number; repetitions: number };
  };
};

const visualPlanIdentityFields = [
  "runId", "briefId", "recipeId", "capabilityCandidateId", "modelId", "commandProfile", "commandProfileDigest", "arm", "repetition", "prompt", "fixture", "route",
] as const satisfies readonly (keyof VisualBenchmarkPlanEntry)[];

const validateVisualEvidenceIdentity = (input: Pick<ReleaseVisualEvidence, "suite" | "candidates" | "plan" | "results">) => {
  const issues: string[] = [];
  const briefs = new Map(input.suite.briefs.map((b) => [b.id, b]));
  let candidates: VisualCapabilityCandidate[];
  try { candidates = validateVisualCandidates(input.candidates); } catch (e) { return [errMsg(e)]; }
  const candsById = new Map(candidates.map((c) => [c.id, c]));
  for (const c of candidates) if (!c.commandProfileDigest) issues.push(`visual candidate ${c.id} is missing its command-profile digest`);

  const planByRunId = new Map<string, VisualBenchmarkPlanEntry>();
  for (const e of input.plan.entries) {
    planByRunId.set(e.runId, e);
    const brief = briefs.get(e.briefId);
    if (!brief) issues.push(`visual plan references unknown suite brief ${e.briefId}`);
    else for (const f of ["recipeId", "prompt", "fixture", "route"] as const) if (e[f] !== brief[f]) issues.push(`visual plan brief identity does not match suite for ${e.briefId}/${f}`);
    const cand = candsById.get(e.capabilityCandidateId);
    if (!cand) issues.push(`visual plan references unknown candidate ${e.capabilityCandidateId}`);
    else for (const [f, label] of [["modelId", "model"], ["commandProfile", "command profile"], ["commandProfileDigest", "command-profile digest"]] as const) {
      if (e[f] !== cand[f]) issues.push(`visual plan candidate ${label} does not match candidates for ${e.capabilityCandidateId}`);
    }
    if (!e.commandProfileDigest) issues.push(`visual plan entry ${e.runId} is missing its command-profile digest`);
  }
  if (!Array.isArray(input.results)) return [...issues, "visual results must be an array"];
  const resultsByRunId = new Map<string, VisualBenchmarkRunResult>();
  for (const r of input.results) {
    if (resultsByRunId.has(r.runId)) issues.push(`visual results contain duplicate run ${r.runId}`);
    resultsByRunId.set(r.runId, r);
    const e = planByRunId.get(r.runId);
    if (!e) { issues.push(`visual results contain run ${r.runId} absent from the validated plan`); continue; }
    for (const f of visualPlanIdentityFields) if (r[f] !== e[f]) issues.push(`visual result ${r.runId} does not match its plan entry for ${f}`);
    for (const [f, label] of [["benchmarkVersion", "benchmark identity"], ["skillRangerVersion", "release identity"], ["skillRangerChecksum", "checksum"]] as const) {
      if (r[f] !== input.plan[f]) issues.push(`visual result ${r.runId} ${label} does not match the plan`);
    }
    if (!r.commandProfileDigest) issues.push(`visual result ${r.runId} is missing its command-profile digest`);
    const failure = visualBenchmarkExecutionFailureReason(r);
    if (failure) issues.push(failure);
  }
  for (const runId of planByRunId.keys()) if (!resultsByRunId.has(runId)) issues.push(`visual plan entry ${runId} has no retained result`);
  return issues;
};

const requiredEvidenceRoles = [
  "visual-suite", "visual-candidates", "visual-command-profile-weak", "visual-command-profile-medium", "visual-command-profile-strong",
  "visual-plan", "visual-results", "visual-aggregate", "capability-record", "public-review-package", "private-mapping", "human-review-1", "human-review-2", "baseline-suite", "baseline-evidence",
];

export const evaluateReleaseHandoff = (input: ReleaseHandoffEvaluationInput): ReleaseHandoff => {
  const sourceIssues = input.sourceIssues ?? [];
  const artifactReasons = input.releaseArtifacts.ok ? [] : (input.releaseArtifacts.issues.length > 0 ? input.releaseArtifacts.issues : ["frontend release artifacts are not valid"]);
  const visualReasons: string[] = [], baselineReasons: string[] = [], bundleReasons: string[] = [];
  let visualReport: VisualBenchmarkReport | undefined, baselineReport: ReleaseBaselineGateReport | undefined;
  const availableRoles = new Set(input.evidenceFiles.flatMap((f) => f.roles));
  const missingRoles = requiredEvidenceRoles.filter((r) => !availableRoles.has(r));
  for (const role of missingRoles) bundleReasons.push(`evidence bundle is missing required retained artifact: ${role}`);

  if (!input.visual) visualReasons.push("complete 96-run visual benchmark evidence is required");
  else {
    const v = input.visual;
    try {
      visualReasons.push(...validateVisualBenchmarkSuite(v.suite));
      validateVisualBenchmarkPlan(v.plan);
      visualReasons.push(...validateVisualEvidenceIdentity(v));
      pushChecks(visualReasons, [
        [v.suite.version !== "visual-benchmark-v1", "visual benchmark suite identity is not visual-benchmark-v1"],
        [v.suite.skillRangerVersion !== frontendReleaseVersion, `visual benchmark suite is not pinned to ${frontendReleaseVersion}`],
        [!input.releaseArtifacts.visualBenchmarkDigest, "pinned visual benchmark suite digest is missing"],
        [Boolean(input.releaseArtifacts.visualBenchmarkDigest && canonicalDigest(v.suite) !== input.releaseArtifacts.visualBenchmarkDigest), "visual benchmark suite does not match the pinned release artifact"],
        [v.plan.benchmarkVersion !== v.suite.version, "visual plan benchmark identity does not match the suite"],
        [v.plan.skillRangerVersion !== frontendReleaseVersion, `visual plan is not pinned to ${frontendReleaseVersion}`],
        [v.plan.skillRangerChecksum !== v.suite.skillRangerChecksum, "visual plan checksum does not match the suite"],
      ]);
      for (const c of v.candidates) {
        const ret = input.evidenceFiles.find((f) => f.roles.includes(`visual-command-profile-${c.id}`));
        if (!ret) visualReasons.push(`visual candidate ${c.id} command profile was not retained`);
        else if (c.commandProfileDigest && `sha256:${ret.sha256}` !== c.commandProfileDigest) visualReasons.push(`visual candidate ${c.id} command-profile digest does not match retained bytes`);
      }
      const capIssues = validateCapabilityRecord(v.capabilityRecord);
      visualReasons.push(...capIssues.map((i) => `capability record: ${i}`));
      const aggregate = aggregateVisualBenchmark({
        suite: v.suite, plan: v.plan, results: v.results, reviewPackage: v.reviewPackage,
        privateMapping: v.privateMapping, reviews: v.reviews, publicReviewDir: v.publicReviewDir,
      });
      visualReport = aggregate;
      if (canonicalJson(aggregate) !== canonicalJson(v.aggregateReport)) visualReasons.push("visual aggregate report does not match the immutable plan, results, mapping, and reviews");
      if (aggregate.promotion.verdict !== "promotable") visualReasons.push(...aggregate.promotion.blockingReasons);
      if (capIssues.length === 0) {
        const cid = v.capabilityRecord.candidateId;
        if (!(cid in aggregate.byCapability) || cid === "unknown") visualReasons.push(`capability record candidate ${cid} is not one of the frozen candidates`);
        else {
          const m = aggregate.byCapability[cid as "weak" | "medium" | "strong"];
          for (const k of ["meanQuality", "catastrophicFailureRate", "verificationSuccessRate", "withinConditionVariance", "meanRepairIterations"] as const) {
            if (v.capabilityRecord.metrics[k] !== m[k]) visualReasons.push(`capability record ${k} does not match the aggregate report`);
          }
          const relPaths = m.evidencePaths.map((p) => path.relative(path.dirname(v.aggregateReportPath), path.resolve(p)).replaceAll(path.sep, "/")).sort();
          pushChecks(visualReasons, [
            [v.capabilityRecord.sampleCount !== m.sampleCount, "capability record sampleCount does not match the aggregate report"],
            [canonicalJson([...v.capabilityRecord.modelIds].sort()) !== canonicalJson([...m.modelIds].sort()), "capability record modelIds do not match the aggregate report"],
            [canonicalJson([...v.capabilityRecord.evidencePaths].sort()) !== canonicalJson(relPaths), "capability record evidencePaths do not match the aggregate report"],
          ]);
        }
      }
      const missingShots = v.results.filter((r) => !Array.isArray(r.artifactPaths) || !r.artifactPaths.some((a) => renderedExt.test(a)));
      pushChecks(visualReasons, [
        [v.results.length !== 96, "visual benchmark must retain all 96 run results"],
        [v.reviewPackage.pairs.length !== 48 || v.privateMapping.pairs.length !== 48, "visual benchmark must retain all 48 blind pairs"],
        [missingShots.length > 0, `visual benchmark runs are missing screenshots: ${missingShots.map(({ runId }) => runId).join(", ")}`],
        [countShots(v.results) < 96, "visual benchmark must retain at least one screenshot for every run"],
        [v.reviews.length !== 2, "visual promotion requires exactly two human reviews"],
      ]);
    } catch (e) { visualReasons.push(errMsg(e)); }
  }

  if (!input.baseline) baselineReasons.push("matched without-skill, old-skill, and current-skill baseline evidence is required");
  else {
    try {
      const suiteIssues = validateFrontendEvalSuite(input.baseline.suite);
      if (!input.releaseArtifacts.frontendEvalSuiteDigest) baselineReasons.push("pinned frontend eval suite digest is missing");
      else if (canonicalDigest(input.baseline.suite) !== input.releaseArtifacts.frontendEvalSuiteDigest) baselineReasons.push("frontend eval suite does not match the pinned release artifact");
      const validation = validateFrontendTaskEvidence(input.baseline.suite, input.baseline.evidence);
      const variance = summarizeFrontendVariance(input.baseline.evidence, input.baseline.suite);
      baselineReport = { suiteName: input.baseline.suite.name, validation, variance };
      baselineReasons.push(...suiteIssues.map((i) => `frontend eval suite: ${i}`), ...validation.issues, ...variance.issues);
      const baselines = new Set(input.baseline.evidence.baselines ?? []);
      pushChecks(baselineReasons, [
        [!validation.metrics.promotionReady, "matched baseline task-evidence gate is not promotable"],
        [!variance.promotionReady, "matched baseline variance gate is not promotable"],
        ...(["without-skill", "old-skill", "current-skill"].map((req): [boolean, string] => [!baselines.has(req), `matched baseline evidence is missing ${req}`])),
        [baselines.size !== 3, "matched baseline evidence must contain exactly three arms"],
        [(input.baseline.evidence.repetitions ?? 1) < 3, "matched baseline evidence requires at least three repetitions"],
      ]);
    } catch (e) { baselineReasons.push(`matched baseline evidence is invalid: ${errMsg(e)}`); }
  }

  visualReasons.push(...sourceIssues.filter(isVisualIssue));
  baselineReasons.push(...sourceIssues.filter(isBaselineIssue));
  bundleReasons.push(...sourceIssues.filter((i) => !isVisualIssue(i) && !isBaselineIssue(i)));
  const makeGate = (reasons: string[]): ReleaseGate => ({ verdict: reasons.length === 0 ? "promotable" : "not-promotable", blockingReasons: unique(reasons) });
  const artifactGate = { ...makeGate(artifactReasons), ruleContract: input.releaseArtifacts.ruleContract };
  const visualGate = { ...makeGate(visualReasons), ...(visualReport ? { report: visualReport } : {}) };
  const baselineGate = { ...makeGate(baselineReasons), ...(baselineReport ? { report: baselineReport } : {}) };
  const visualResults = Array.isArray(input.visual?.results) ? input.visual.results : [];
  const baselineRuns = Array.isArray(input.baseline?.evidence?.runs) ? input.baseline.evidence.runs : [];
  const blockingReasons = unique([
    ...artifactGate.blockingReasons.map((r) => `release artifacts: ${r}`),
    ...visualGate.blockingReasons.map((r) => `visual benchmark gate: ${r}`),
    ...baselineGate.blockingReasons.map((r) => `baseline gate: ${r}`),
    ...bundleReasons,
  ]);
  return {
    schemaVersion: "1.0", releaseVersion: input.releaseArtifacts.releaseVersion, packageVersion: input.releaseArtifacts.packageVersion,
    verdict: blockingReasons.length === 0 ? "promotable" : "not-promotable", blockingReasons,
    gates: { artifacts: artifactGate, visual: visualGate, baseline: baselineGate },
    evidenceBundle: {
      files: input.evidenceFiles, requiredRoles: requiredEvidenceRoles, missingRoles,
      visual: {
        runResults: visualResults.length, screenshots: countShots(visualResults),
        reviewPairs: Array.isArray(input.visual?.reviewPackage?.pairs) ? input.visual.reviewPackage.pairs.length : 0,
        humanReviews: Array.isArray(input.visual?.reviews) ? input.visual.reviews.length : 0,
      },
      baseline: {
        runs: baselineRuns.length,
        artifacts: baselineRuns.reduce((n, r) => n + (Array.isArray(r.artifacts) ? r.artifacts.length : 0), 0),
        repetitions: input.baseline?.evidence?.repetitions ?? 0,
      },
    },
  };
};

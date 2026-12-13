import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import path from "node:path";
import { packageRoot } from "../../paths.ts";
import type { VisualBenchmarkBrief, VisualBenchmarkSuite, VisualCriterion } from "./types.ts";

export const visualCriteria: VisualCriterion[] = [
  "product-specificity", "hierarchy", "composition", "typography", "color-roles",
  "state-quality", "responsive-transformation", "accessibility", "implementation-coherence", "ai-slop-risk",
];
export const visualRecipeIds = [
  "operational-command-center", "consumer-discovery", "developer-tool", "editorial-content",
  "marketing-landing", "saas-workspace", "e-commerce", "mobile-consumer-app",
] as const;

const defaultSuitePath = path.join(packageRoot, "evals/frontend/visual-benchmark/suite.json");
type SuiteManifest = Omit<VisualBenchmarkSuite, "briefs"> & { briefs: Array<string | VisualBenchmarkBrief> };

export const validateVisualBenchmarkSuite = (suite: VisualBenchmarkSuite): string[] => {
  const issues: string[] = [];
  if (suite.schemaVersion !== "1.0") issues.push("schemaVersion must be 1.0");
  if (suite.version !== "visual-benchmark-v1") issues.push("version must be visual-benchmark-v1");
  if (suite.briefs.length !== 8) issues.push("suite must contain exactly eight briefs");
  if (new Set(suite.briefs.map((b) => b.id)).size !== suite.briefs.length) issues.push("brief ids must be unique");
  if (suite.briefs.map((b) => b.recipeId).join("|") !== visualRecipeIds.join("|")) issues.push("brief recipe order must be frozen");
  for (const b of suite.briefs) {
    if (b.schemaVersion !== "1.0") issues.push(`${b.id}: schemaVersion must be 1.0`);
    if (b.requiredViewports.join(",") !== "390,768,1440") issues.push(`${b.id}: fixed viewports required`);
    for (const s of ["loading", "empty", "error", "success"]) if (!b.requiredStates.includes(s)) issues.push(`${b.id}: missing state ${s}`);
    for (const item of ["metrics", "testimonials", "people"] as const) if (!b.forbiddenInvention.includes(item)) issues.push(`${b.id}: missing forbidden invention ${item}`);
    if (b.scoringCriteria.length !== 10 || visualCriteria.some((c) => !b.scoringCriteria.includes(c))) issues.push(`${b.id}: all ten criteria required`);
    if (!b.prompt.toLowerCase().includes("screenshot") || !/critique/i.test(b.prompt) || !/recheck/i.test(b.prompt)) issues.push(`${b.id}: prompt must freeze evidence lifecycle`);
  }
  return issues;
};

const finalizeSuite = (manifest: SuiteManifest, briefs: VisualBenchmarkBrief[]): VisualBenchmarkSuite => {
  const suite = { ...manifest, briefs } as VisualBenchmarkSuite;
  const issues = validateVisualBenchmarkSuite(suite);
  if (issues.length) throw new Error(`Invalid visual benchmark suite: ${issues.join("; ")}`);
  return suite;
};

export const loadVisualBenchmarkSuite = async (suitePath = defaultSuitePath): Promise<VisualBenchmarkSuite> => {
  const resolved = path.resolve(suitePath), base = path.dirname(resolved);
  const manifest = JSON.parse(await readFile(resolved, "utf8")) as SuiteManifest;
  const briefs = await Promise.all(manifest.briefs.map(async (e) => (typeof e === "string" ? JSON.parse(await readFile(path.resolve(base, e), "utf8")) as VisualBenchmarkBrief : e)));
  return finalizeSuite(manifest, briefs);
};

export const loadVisualBenchmarkSuiteSync = (suitePath = defaultSuitePath): VisualBenchmarkSuite => {
  const resolved = path.resolve(suitePath), base = path.dirname(resolved);
  const manifest = JSON.parse(readFileSync(resolved, "utf8")) as SuiteManifest;
  const briefs = manifest.briefs.map((e) => (typeof e === "string" ? JSON.parse(readFileSync(path.resolve(base, e), "utf8")) as VisualBenchmarkBrief : e));
  return finalizeSuite(manifest, briefs);
};

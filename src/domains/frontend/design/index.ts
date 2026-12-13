import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultDomainsRoot } from "../../../paths.ts";
import type { VerificationReport } from "../../../runtime/types.ts";
import type { ProjectFingerprint } from "../../../types.ts";
import type { DesignBrief, DesignDirection, DesignRecipe } from "./types.ts";
import { frontendRecipeFiles } from "./catalog.ts";
import { compareRecipeExamplePack } from "./example-comparison.ts";
import { loadRecipeExamplePacks } from "./examples.ts";
import { isRecord } from "./validate-utils.ts";

export * from "./types.ts";
export * from "./catalog.ts";
export * from "./library-types.ts";
export * from "./library.ts";
export * from "./craft.ts";
export * from "./dna-extraction.ts";
export * from "./example-types.ts";
export * from "./examples.ts";
export * from "./example-comparison.ts";
export * from "./example-renderer.ts";
export * from "./generate-example-assets.ts";
export * from "./policy-types.ts";
export * from "./policy.ts";
export * from "./identity-fingerprint.ts";
export * from "./diversification-log.ts";
export * from "./repair.ts";
export * from "./validation.ts";
export * from "./browser.ts";
export * from "./source-validation.ts";
export * from "./visual-loop-types.ts";
export * from "./visual-loop.ts";
export * from "./execution-trace.ts";
export * from "./critic.ts";
export * from "./evidence-types.ts";
export * from "./evidence-plan.ts";
export * from "./mechanical.ts";
export * from "./browser-checks.ts";
export * from "./adapter.ts";
export * from "./evidence.ts";
export * from "./ui-evidence.ts";
export * from "./visual-verification.ts";

export const asDesignBrief = (value: unknown): DesignBrief | undefined => {
  if (!isRecord(value)) return undefined;
  const c = value as Partial<DesignBrief>;
  return c.schemaVersion === "1.0" && isRecord(c.product) && isRecord(c.surface) && isRecord(c.evidence) && Array.isArray(c.evidence.observed)
    ? c as DesignBrief : undefined;
};

const recipesRoot = path.join(defaultDomainsRoot, "frontend", "recipes");
const legacyRequiredStates = ["loading", "empty", "error", "success"] as const;

export const loadFrontendRecipes = async (): Promise<DesignRecipe[]> =>
  Promise.all(frontendRecipeFiles.map(async (f) => JSON.parse(await readFile(path.join(recipesRoot, f), "utf8")) as DesignRecipe));

const words = (value: string) => new Set(value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));

export const recommendFrontendRecipe = (brief: DesignBrief, recipes: DesignRecipe[]) => {
  const evidence = words([brief.product.domain, brief.product.primaryTask, brief.surface.type, ...brief.product.contentTypes, ...brief.product.stakes].join(" "));
  return recipes.map((recipe) => {
    const signalHits = recipe.domainSignals.filter((s) => [...words(s)].some((w) => evidence.has(w)));
    const stateHits = recipe.requiredStates.filter((s) => brief.surface.requiredStates.includes(s));
    return {
      recipe,
      score: Number((signalHits.length * 0.15 + stateHits.length * 0.03).toFixed(3)),
      reasons: [
        ...(signalHits.length > 0 ? [`domain signals: ${signalHits.join(", ")}`] : []),
        ...(stateHits.length > 0 ? [`state fit: ${stateHits.join(", ")}`] : []),
      ],
    };
  }).sort((a, b) => b.score - a.score || a.recipe.id.localeCompare(b.recipe.id));
};

const section = (title: string, lines: string[]) =>
  `## ${title}\n\n${lines.length > 0 ? lines.map((l) => `- ${l}`).join("\n") : "- None"}`;

export const compileDesignMarkdown = (brief: DesignBrief, direction: DesignDirection, report?: VerificationReport) => [
  "# Design Contract", "",
  `Generated from canonical .design JSON artifacts. Recipe: \`${direction.recipeId}\`.`, "",
  section("Product", [`Domain: ${brief.product.domain}`, `Primary actor: ${brief.product.primaryUserOrActor}`, `Primary task: ${brief.product.primaryTask}`, `Primary action: ${brief.surface.primaryAction}`]), "",
  section("Direction", [`Thesis: ${direction.thesis}`, `Product reason: ${direction.productReason}`, `Signature move: ${direction.signatureMove}`, `Destructive critique: ${direction.destructiveCritique}`]), "",
  section("Selected Rules", direction.selectedRuleIds ?? []), "",
  section("Axes", Object.entries(direction.axes).map(([k, v]) => `${k}: ${v}`)), "",
  section("Required States", brief.surface.requiredStates), "",
  section("Responsive", brief.surface.supportedViewports.map((v) => `${v}px`)), "",
  section("Rejected Defaults", direction.rejectedDefaults), "",
  section("Verification", report ? [`Outcome: ${report.outcome}`, `Hard gates: ${report.gates.hardPassed ? "passed" : "failed"}`, ...report.residualRisks] : ["Outcome: not-run"]), "",
].join("\n");

export const compileDesignMarkdownWithExamples = async (brief: DesignBrief, direction: DesignDirection, report?: VerificationReport) => {
  const pack = (await loadRecipeExamplePacks()).find(({ recipeId }) => recipeId === direction.recipeId);
  if (!pack) throw new Error(`No recipe example pack is bundled for ${direction.recipeId}.`);
  const goodRef = pack.scenes.find((s) => s.id === "good-desktop-success");
  const badRef = pack.scenes.find((s) => s.id === "bad-desktop-success");
  const comparison = direction.selectedRuleIds === undefined ? undefined : compareRecipeExamplePack(pack, direction);
  return [
    compileDesignMarkdown(brief, direction, report).trimEnd(),
    section("Worked Examples", [
      `Pack: domains/frontend/examples/${pack.recipeId}/example.json`,
      `Good desktop reference: ${goodRef?.id ?? "missing"}`,
      `Bad desktop reference: ${badRef?.id ?? "missing"} (violations: ${badRef?.violatedRuleIds.join(", ") ?? "none"})`,
      ...(comparison ? [
        `Selected rules matched in the good reference: ${comparison.matchedRuleIds.join(", ") || "none"}`,
        `Selected rules also shown as violated in the bad reference: ${comparison.matchedViolationRuleIds.join(", ") || "none"}`,
        ...(comparison.findings.length > 0 ? [`Comparison findings: ${comparison.findings.join(" ")}`] : []),
      ] : []),
    ]), "",
  ].join("\n");
};

export const compileDesignFile = async (input: { brief: DesignBrief; direction: DesignDirection; report?: VerificationReport; outputPath: string }) => {
  const markdown = await compileDesignMarkdownWithExamples(input.brief, input.direction, input.report);
  await mkdir(path.dirname(input.outputPath), { recursive: true });
  await writeFile(input.outputPath, markdown, "utf8");
  return { outputPath: path.resolve(input.outputPath), bytes: Buffer.byteLength(markdown), markdown };
};

export const readJsonArtifact = async <T>(filePath: string): Promise<T> => JSON.parse(await readFile(filePath, "utf8")) as T;

export const createDesignBriefScaffold = (
  fingerprint: ProjectFingerprint,
  input: { domain?: string; primaryUserOrActor?: string; primaryTask?: string; surfaceType?: string; primaryAction?: string; requiredStates?: string[] },
): DesignBrief => ({
  schemaVersion: "1.0",
  product: { domain: input.domain ?? "unknown", primaryUserOrActor: input.primaryUserOrActor ?? "unknown", primaryTask: input.primaryTask ?? "unknown", contentTypes: [], usageFrequency: "unknown", stakes: [] },
  surface: { type: input.surfaceType ?? "unknown", primaryAction: input.primaryAction ?? "unknown", supportedViewports: [390, 1440], requiredStates: [...(input.requiredStates ?? legacyRequiredStates)] },
  direction: { requestedTone: [], antiGoals: ["generic product-agnostic UI", "invented users, metrics, testimonials, or brand assets"], existingDirection: "unknown" },
  evidence: {
    observed: [
      ...fingerprint.projectTypes.map((e) => ({ statement: `Project type: ${e.type}`, source: "project scan" })),
      ...fingerprint.frameworks.map((e) => ({ statement: `Framework: ${e.name}`, source: e.evidence.join(", ") })),
      ...fingerprint.styling.map((e) => ({ statement: `Styling: ${e.name}`, source: e.evidence.join(", ") })),
    ],
    inferred: [],
    assumed: [],
    unknown: [
      ...(!input.domain ? [{ statement: "Product domain is unknown." }] : []),
      ...(!input.primaryUserOrActor ? [{ statement: "Primary user or actor is unknown." }] : []),
      ...(!input.primaryTask ? [{ statement: "Primary task is unknown." }] : []),
    ],
  },
});

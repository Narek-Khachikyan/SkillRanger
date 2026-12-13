import path from "node:path";
import { readFileSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import {
  compareDesignVariants, createUiEvidenceCapturePlan, createVisualCriticInput,
  executeUiEvidenceCapture, verifyVisualResult,
  type BoundedRepairRequest, type DesignBrief, type DesignDirection, type DesignExecutionPolicy,
  type DesignVariantMetadata, type UiEvidenceBundle, type VisualCriticInput,
  type VisualCriticReport, type VisualRun,
} from "../../domains/frontend/design/index.ts";
import type { VerificationFinding } from "../../runtime/types.ts";
import { McpToolError, mcpToolEffects, type JsonObject, type McpToolDefinition, type McpToolErrorCode, type McpToolHandler } from "./types.ts";
import {
  digestSchema, jsonToolResult, nonEmptyStr, nonEmptyStrArr, openObj, optionalInt,
  requireString, resolveProjectRoot, str, strictObj, toolDef,
} from "./utils.ts";

const obj = { type: "object" } as const;
const stringArraySchema = nonEmptyStrArr();

const examplePackBlockSchema = strictObj({
  kind: str(undefined, { enum: ["heading", "copy", "action", "list", "media", "status"] }),
  label: nonEmptyStr(),
  emphasis: { type: "integer", enum: [1, 2, 3] },
}, ["kind", "label", "emphasis"]);

const examplePackSceneSchema = strictObj({
  id: str(undefined, { pattern: "^[a-z0-9-]+$" }),
  quality: str(undefined, { enum: ["good", "bad"] }),
  viewport: str(undefined, { enum: ["desktop", "mobile"] }),
  state: str(undefined, { enum: ["success", "loading", "empty", "error"] }),
  title: nonEmptyStr(), primaryAction: nonEmptyStr(),
  blocks: { type: "array", minItems: 1, items: examplePackBlockSchema },
  appliedRuleIds: stringArraySchema, violatedRuleIds: stringArraySchema,
  asset: str(undefined, { pattern: "^assets/[a-z0-9-]+\\.svg$" }), assetPath: nonEmptyStr(),
}, ["id", "quality", "viewport", "state", "title", "primaryAction", "blocks", "appliedRuleIds", "violatedRuleIds", "asset", "assetPath"]);

const examplePackSchema = strictObj({
  schemaVersion: { const: "1.0" }, recipeId: nonEmptyStr(), productScenario: nonEmptyStr(),
  differenceExplanation: nonEmptyStrArr({ minItems: 3 }), sourcePath: nonEmptyStr(),
  scenes: { type: "array", minItems: 10, maxItems: 10, items: examplePackSceneSchema },
}, ["schemaVersion", "recipeId", "productScenario", "differenceExplanation", "sourcePath", "scenes"]);

const executionTraceSchema = strictObj({
  schemaVersion: { const: "1.0" }, id: nonEmptyStr(), directionPath: nonEmptyStr(),
  directionDigest: digestSchema, recipeId: nonEmptyStr(), examplePackPath: nonEmptyStr(),
  examplePackDigest: digestSchema, ruleSelectionDigest: digestSchema,
}, ["schemaVersion", "id", "directionPath", "directionDigest", "recipeId", "examplePackPath", "examplePackDigest", "ruleSelectionDigest"]);

const visualCriticReportSchema = JSON.parse(readFileSync(
  new URL("../../../registry/skills/frontend.visual-critic/output.schema.json", import.meta.url), "utf8",
)) as JsonObject;

const stateListSchema = nonEmptyStrArr({
  minItems: 1,
  description: "States listed here require browser evidence at every supported viewport. Do not list viewport-specific interaction states unless they must be verified at every supported width.",
});

const criticCandidateSchema = openObj({
  variantId: nonEmptyStr(), directionPath: nonEmptyStr(), evidenceId: nonEmptyStr(), screenshotPaths: nonEmptyStrArr({ minItems: 1 }),
}, ["variantId", "directionPath", "evidenceId", "screenshotPaths"]);

const stateSynchronizationSchema = openObj({
  status: str(undefined, { enum: ["verified", "mismatch", "not-applicable"] }),
  path: nonEmptyStr(), observations: nonEmptyStrArr({ minItems: 1 }), action: str(),
  changes: { type: "array", items: openObj({ locator: nonEmptyStr(), before: str(), after: str() }, ["locator", "before", "after"]) },
  reason: str(),
}, ["status", "path", "observations"]);

const capturePolicySchema = openObj({ requiredStates: stateListSchema }, ["requiredStates"]);
const verifiedEvidenceSchema = openObj({
  captures: { type: "array", items: openObj({ stateRendered: { type: "boolean" }, stateSynchronization: stateSynchronizationSchema }, ["stateSynchronization"]) },
  requiredViewports: { type: "array" }, requiredStates: stateListSchema,
}, ["captures", "requiredViewports", "requiredStates"]);

export const visualToolDefinitions: McpToolDefinition[] = [
  toolDef(
    mcpToolEffects.commandAndArtifactWrite, "capture_ui_evidence", "Capture UI evidence",
    "Create and execute the canonical browser evidence matrix.",
    openObj({
      brief: openObj({ surface: capturePolicySchema }, ["surface"]), policy: capturePolicySchema,
      evidenceId: str(), variantId: str(), sourceIdentity: str(), baseUrl: str(), commandTemplate: str(), outputDir: str(),
      confirm: { type: "boolean", description: "Must be true after the host reviews commandTemplate, baseUrl, and outputDir." },
      projectRoot: str(), route: str(), iteration: { type: "integer", minimum: 0 }, timeoutPerCaptureMs: { type: "number" },
    }, ["brief", "policy", "evidenceId", "variantId", "sourceIdentity", "baseUrl", "commandTemplate", "outputDir", "confirm"]),
  ),
  toolDef(
    mcpToolEffects.readOnly, "compare_design_variants", "Compare design variants",
    "Prepare a host-attested actor-separated critic review for one candidate, or a comparative critic review for two or three candidates. Distinct generatorActorId and criticActorId values record only the host's assertion of actor separation; they do not technically prove independent execution. For one candidate, the critic must return a full scorecard, strengths, weaknesses, AI-slop findings, and either selected or no-acceptable-variant using only that candidate's evidence and no implementation code. criticReport must be a VisualCriticReport v1 (schemaVersion 1.1; legacy 1.0 reports remain loadable on their original 9-code vocabulary); the strict-run critic-report evidence contract is the different CriticReportV2 (schemaVersion 2.0).",
    openObj({
      policyId: str(), generatorActorId: str(), criticActorId: str(),
      candidates: { type: "array", minItems: 1, maxItems: 3, items: criticCandidateSchema }, criticReport: visualCriticReportSchema,
    }, ["policyId", "generatorActorId", "criticActorId", "candidates"]),
  ),
  toolDef(
    mcpToolEffects.readOnly, "verify_visual_result", "Verify visual result",
    "Run the canonical strict final visual verifier. criticReport must be a VisualCriticReport v1 (schemaVersion 1.1; legacy 1.0 reports remain loadable on their original 9-code vocabulary), not the CriticReportV2 evidence shape.",
    openObj({
      workflowId: str(),
      policy: openObj({ requiredViewports: { type: "array" }, requiredStates: stateListSchema }, ["requiredViewports", "requiredStates"]),
      visualRun: openObj({ history: { type: "array" }, variantIds: { type: "array" }, artifacts: obj }, ["history", "variantIds", "artifacts"]),
      variant: obj, brief: obj, direction: obj, examplePack: examplePackSchema, executionTrace: executionTraceSchema,
      initialEvidence: verifiedEvidenceSchema, recheckEvidence: verifiedEvidenceSchema, criticReport: visualCriticReportSchema,
      boundedRepairRequest: obj, boundedRepairFindings: { type: "array", items: obj },
    }, ["workflowId", "policy", "visualRun", "variant", "brief", "direction", "initialEvidence", "recheckEvidence", "criticReport", "boundedRepairFindings"]),
  ),
];

const isOutside = (root: string, candidate: string) => {
  const rel = path.relative(root, candidate);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
};

const realpathFromExistingAncestor = async (value: string) => {
  let ancestor = value;
  const tail: string[] = [];
  while (true) {
    try { await lstat(ancestor); }
    catch (error) {
      if (!(typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT")) throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      tail.unshift(path.basename(ancestor));
      ancestor = parent;
      continue;
    }
    if (tail.length > 0 && !(await stat(ancestor)).isDirectory()) throw new Error("an existing output-path ancestor is not a directory");
    return path.resolve(await realpath(ancestor), ...tail);
  }
};

const assertContainedPath = async (projectRoot: string, canonicalProjectRoot: string, resolvedPath: string, label: string, detailKey: "outputDir" | "artifactPath") => {
  let canonicalPath: string;
  try { canonicalPath = await realpathFromExistingAncestor(resolvedPath); }
  catch { throw new McpToolError("invalid-arguments", `capture_ui_evidence ${label} must have a valid existing component chain within projectRoot.`, { projectRoot, [detailKey]: resolvedPath }); }
  if (isOutside(projectRoot, resolvedPath) || isOutside(canonicalProjectRoot, canonicalPath)) {
    throw new McpToolError("invalid-arguments", `capture_ui_evidence ${label} must stay within projectRoot.`, { projectRoot, [detailKey]: resolvedPath });
  }
};

const resolveProjectOutputDir = async (projectRoot: string, value: unknown) => {
  const outputDir = path.resolve(projectRoot, requireString(value, "outputDir"));
  if (isOutside(projectRoot, outputDir)) throw new McpToolError("invalid-arguments", "capture_ui_evidence outputDir must stay within projectRoot.", { projectRoot, outputDir });
  const existing = await stat(outputDir).catch(() => undefined);
  if (existing && !existing.isDirectory()) throw new McpToolError("invalid-arguments", "capture_ui_evidence outputDir must be a directory or a path that can be created.", { projectRoot, outputDir });
  let canonicalProjectRoot: string;
  try {
    canonicalProjectRoot = await realpath(projectRoot);
    if (!(await stat(canonicalProjectRoot)).isDirectory()) throw new Error("not a directory");
  } catch { throw new McpToolError("invalid-arguments", "capture_ui_evidence projectRoot must be an existing directory.", { projectRoot }); }
  await assertContainedPath(projectRoot, canonicalProjectRoot, outputDir, "outputDir", "outputDir");
  return { outputDir, canonicalProjectRoot };
};

const asToolFailure = async <T>(code: McpToolErrorCode, run: () => T | Promise<T>): Promise<T> => {
  try { return await run(); }
  catch (error) {
    if (error instanceof McpToolError || error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError) throw error;
    throw new McpToolError(code, error instanceof Error ? error.message : String(error));
  }
};

export const visualToolHandlers: Record<string, McpToolHandler> = {
  capture_ui_evidence: async (args) => {
    if (args.confirm !== true) throw new McpToolError("confirmation-required", "capture_ui_evidence requires confirm: true after reviewing commandTemplate, baseUrl, and outputDir.");
    const projectRoot = resolveProjectRoot(args.projectRoot);
    const { outputDir, canonicalProjectRoot } = await resolveProjectOutputDir(projectRoot, args.outputDir);
    const plan = await asToolFailure("invalid-arguments", () => createUiEvidenceCapturePlan({
      evidenceId: requireString(args.evidenceId, "evidenceId"), brief: args.brief as DesignBrief, policy: args.policy as DesignExecutionPolicy,
      variantId: requireString(args.variantId, "variantId"), iteration: optionalInt(args.iteration, "iteration", 0, "non-negative integer"),
      sourceIdentity: requireString(args.sourceIdentity, "sourceIdentity"), baseUrl: requireString(args.baseUrl, "baseUrl"),
      route: typeof args.route === "string" ? args.route : undefined, outputDir,
    }));
    return jsonToolResult(await asToolFailure("capture-failed", () => executeUiEvidenceCapture({
      plan, commandTemplate: requireString(args.commandTemplate, "commandTemplate"), projectRoot,
      timeoutPerCaptureMs: typeof args.timeoutPerCaptureMs === "number" ? args.timeoutPerCaptureMs : undefined,
      assertArtifactPath: (p) => assertContainedPath(projectRoot, canonicalProjectRoot, path.resolve(p), "artifact paths", "artifactPath"),
    })));
  },
  compare_design_variants: async (args) => {
    if (!Array.isArray(args.candidates) || args.candidates.length < 1 || args.candidates.length > 3) {
      throw new McpToolError("invalid-arguments", "compare_design_variants requires one, two, or three candidates.", { argument: "candidates" });
    }
    const criticInput = await asToolFailure("invalid-arguments", () => createVisualCriticInput({
      policyId: requireString(args.policyId, "policyId"), generatorActorId: requireString(args.generatorActorId, "generatorActorId"),
      criticActorId: requireString(args.criticActorId, "criticActorId"), candidates: args.candidates as VisualCriticInput["candidates"],
    }));
    if (args.criticReport === undefined) return jsonToolResult({ status: "critic-required", criticInput });
    return jsonToolResult({ status: "compared", ...await asToolFailure("invalid-arguments", () => compareDesignVariants(criticInput, args.criticReport)) });
  },
  verify_visual_result: async (args) => {
    try {
      return jsonToolResult(verifyVisualResult({
        workflowId: requireString(args.workflowId, "workflowId"),
        policy: args.policy as DesignExecutionPolicy, visualRun: args.visualRun as VisualRun, variant: args.variant as DesignVariantMetadata,
        brief: args.brief as DesignBrief, direction: args.direction as DesignDirection,
        initialEvidence: args.initialEvidence as UiEvidenceBundle, recheckEvidence: args.recheckEvidence as UiEvidenceBundle,
        criticReport: args.criticReport as VisualCriticReport, boundedRepairRequest: args.boundedRepairRequest as BoundedRepairRequest | undefined,
        boundedRepairFindings: (args.boundedRepairFindings ?? []) as VerificationFinding[],
        examplePack: args.examplePack as Parameters<typeof verifyVisualResult>[0]["examplePack"],
        executionTrace: args.executionTrace as Parameters<typeof verifyVisualResult>[0]["executionTrace"],
      }).report);
    } catch (error) {
      if (error instanceof TypeError) throw new McpToolError("invalid-arguments", `verify_visual_result input has an invalid shape: ${error.message}`);
      throw error;
    }
  },
};

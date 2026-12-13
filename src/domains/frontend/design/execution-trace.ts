import type { VerificationFinding } from "../../../runtime/types.ts";
import { compareRecipeExamplePack } from "./example-comparison.ts";
import type { LoadedRecipeExamplePack } from "./example-types.ts";
import type { BoundedRepairRequest, DesignExecutionPolicy } from "./policy-types.ts";
import { validateDesignDirection } from "./validation.ts";
import type { DesignDirection } from "./types.ts";
import type { DesignVariantMetadata } from "./visual-loop-types.ts";
import { digestPattern, hasHardFailure, isRecord, makeFinding, nonEmpty, sha256Digest } from "./validate-utils.ts";

const hardFinding = (code: string, message: string, evidence: string[], remediation: string) =>
  makeFinding("frontend.design-execution-trace", code, "critical", "hard", message, remediation, evidence);

export type DesignExecutionTrace = {
  schemaVersion: "1.0"; id: string; directionPath: string; directionDigest: string;
  recipeId: string; examplePackPath: string; examplePackDigest: string; ruleSelectionDigest: string;
};
export type DesignExecutionTraceSources = { brief: unknown; direction: unknown; examplePack?: unknown; policy?: DesignExecutionPolicy };

export const digestDesignDirection = (direction: DesignDirection): string => sha256Digest(direction);
export const digestRecipeExamplePack = (pack: LoadedRecipeExamplePack): string =>
  sha256Digest({ schemaVersion: pack.schemaVersion, recipeId: pack.recipeId, productScenario: pack.productScenario, differenceExplanation: [...pack.differenceExplanation], scenes: pack.scenes.map(({ assetPath, ...s }) => s) });
export const digestRuleSelection = (selectedRuleIds: readonly string[]): string => sha256Digest([...selectedRuleIds]);

const isLoadedExamplePack = (v: unknown): v is LoadedRecipeExamplePack =>
  isRecord(v) && v.schemaVersion === "1.0" && nonEmpty(v.recipeId) && nonEmpty(v.sourcePath)
  && Array.isArray(v.differenceExplanation) && v.differenceExplanation.every(nonEmpty)
  && Array.isArray(v.scenes) && v.scenes.every((s) => isRecord(s) && nonEmpty(s.id));

const traceAllowedKeys = new Set(["schemaVersion", "id", "directionPath", "directionDigest", "recipeId", "examplePackPath", "examplePackDigest", "ruleSelectionDigest"]);

const traceShapeIssues = (value: unknown): string[] => {
  if (!isRecord(value)) return ["trace must be an object"];
  const issues: string[] = [];
  if (value.schemaVersion !== "1.0") issues.push("trace schemaVersion must be 1.0");
  for (const f of ["id", "directionPath", "recipeId", "examplePackPath"] as const) if (!nonEmpty(value[f])) issues.push(`trace ${f} must be non-empty`);
  for (const f of ["directionDigest", "examplePackDigest", "ruleSelectionDigest"] as const) if (typeof value[f] !== "string" || !digestPattern.test(value[f] as string)) issues.push(`trace ${f} must be a sha256 digest`);
  const unexpected = Object.keys(value).find((k) => !traceAllowedKeys.has(k));
  if (unexpected) issues.push(`trace contains unknown field ${unexpected}`);
  return issues;
};

export const assertValidDesignExecutionTrace: (value: unknown) => asserts value is DesignExecutionTrace = (value) => {
  const issues = traceShapeIssues(value);
  if (issues.length > 0) throw new Error(`Invalid design execution trace: ${issues.join("; ")}`);
};

export const validateMaterialDesignDirection = (brief: unknown, direction: unknown): VerificationFinding[] => {
  const findings = validateDesignDirection(brief, direction);
  if (!isRecord(direction) || !Object.hasOwn(direction, "selectedRuleIds")) {
    findings.push(hardFinding("direction-rule-selection-missing", "Material design execution requires six recorded rule identifiers before implementation.", [], "Select exactly one compatible rule from typography, layout, responsive, color, state, and signature-move before implementation."));
  }
  return findings;
};

const validateSources = (input: DesignExecutionTraceSources): VerificationFinding[] => {
  const findings = validateMaterialDesignDirection(input.brief, input.direction);
  const dir = isRecord(input.direction) ? input.direction : undefined;
  const recipeId = dir && nonEmpty(dir.recipeId) ? dir.recipeId : undefined;
  if (input.policy && recipeId && !input.policy.allowedRecipeIds.includes(recipeId)) {
    findings.push(hardFinding("visual-execution-policy-recipe-mismatch", "The material direction selects a recipe outside the resolved execution policy.", [recipeId], "Use a recipe allowed by the resolved design execution policy."));
  }
  if (!isLoadedExamplePack(input.examplePack)) {
    findings.push(hardFinding("visual-execution-example-pack-missing", "Material visual execution requires the selected recipe's loaded worked-example pack.", recipeId ? [recipeId] : [], "Load the canonical example pack for the selected recipe and attach it before implementation."));
    return findings;
  }
  if (dir && recipeId) {
    try {
      const comp = compareRecipeExamplePack(input.examplePack, { recipeId, selectedRuleIds: Array.isArray(dir.selectedRuleIds) ? dir.selectedRuleIds.filter((id): id is string => typeof id === "string") : undefined });
      if (!comp.ok) findings.push(hardFinding("visual-execution-example-mismatch", "The selected direction is not compatible with the selected recipe's worked examples.", comp.findings, "Use six compatible rules demonstrated by the recipe's good reference scene."));
    } catch (e) {
      findings.push(hardFinding("visual-execution-example-pack-invalid", "The selected worked-example pack could not be compared with the material direction.", [e instanceof Error ? e.message : String(e)], "Load and validate the canonical recipe example pack before material execution."));
    }
  }
  return findings;
};

const traceMismatchFindings = (trace: DesignExecutionTrace, input: DesignExecutionTraceSources): VerificationFinding[] => {
  const findings: VerificationFinding[] = [];
  const dir = isRecord(input.direction) ? input.direction : undefined;
  const pack = isLoadedExamplePack(input.examplePack) ? input.examplePack : undefined;
  if (dir && trace.recipeId !== dir.recipeId) findings.push(hardFinding("visual-execution-trace-mismatch", "The execution trace recipe does not match the supplied direction.", [trace.recipeId, typeof dir.recipeId === "string" ? dir.recipeId : "missing"], "Use the immutable trace created from the same direction and recipe."));
  if (dir && trace.directionDigest !== digestDesignDirection(dir as unknown as DesignDirection)) findings.push(hardFinding("visual-execution-trace-mismatch", "The design direction changed after the execution trace was recorded.", [trace.directionPath, trace.directionDigest], "Restart material execution and record a new trace before implementation."));
  if (pack && trace.examplePackDigest !== digestRecipeExamplePack(pack)) findings.push(hardFinding("visual-execution-trace-mismatch", "The worked-example pack changed after the execution trace was recorded.", [trace.examplePackPath, trace.examplePackDigest], "Restart material execution with the current validated example pack."));
  if (dir && Array.isArray(dir.selectedRuleIds) && trace.ruleSelectionDigest !== digestRuleSelection(dir.selectedRuleIds.filter((id): id is string => typeof id === "string"))) {
    findings.push(hardFinding("visual-execution-trace-mismatch", "The selected rule identifiers changed after the execution trace was recorded.", [trace.directionPath, trace.ruleSelectionDigest], "Restart material execution and record the current six-rule selection before implementation."));
  }
  return findings;
};

export const validateMaterialVisualExecution = (input: DesignExecutionTraceSources & { trace?: unknown; requireTrace?: boolean }): VerificationFinding[] => {
  const findings = validateSources(input);
  if (input.trace === undefined) {
    if (input.requireTrace !== false) findings.push(hardFinding("visual-execution-trace-missing", "Material visual execution has no persisted design execution trace.", [], "Record the direction and worked-example decision before implementation."));
    return findings;
  }
  const shapeIssues = traceShapeIssues(input.trace);
  if (shapeIssues.length > 0) return [...findings, hardFinding("visual-execution-trace-invalid", "The persisted design execution trace is malformed.", shapeIssues, "Regenerate the trace using the published design execution trace contract.")];
  return [...findings, ...traceMismatchFindings(input.trace as DesignExecutionTrace, input)];
};

export const createDesignExecutionTrace = (input: {
  id: string; directionPath: string; examplePackPath: string; brief?: unknown; direction: DesignDirection; examplePack: LoadedRecipeExamplePack; policy?: DesignExecutionPolicy;
}): DesignExecutionTrace => {
  const sourceFindings = validateSources({ brief: input.brief ?? {}, direction: input.direction, examplePack: input.examplePack, policy: input.policy });
  if (hasHardFailure(sourceFindings)) throw new Error(`Cannot create design execution trace: ${sourceFindings.map(({ code }) => code).join(", ")}`);
  if (!nonEmpty(input.id) || !nonEmpty(input.directionPath) || !nonEmpty(input.examplePackPath)) throw new Error("Cannot create design execution trace: id and source paths must be non-empty");
  if (!Array.isArray(input.direction.selectedRuleIds)) throw new Error("Cannot create design execution trace: six rule identifiers are required");
  return {
    schemaVersion: "1.0", id: input.id, directionPath: input.directionPath, directionDigest: digestDesignDirection(input.direction),
    recipeId: input.direction.recipeId, examplePackPath: input.examplePackPath, examplePackDigest: digestRecipeExamplePack(input.examplePack),
    ruleSelectionDigest: digestRuleSelection(input.direction.selectedRuleIds),
  };
};

export const validateDesignVariantAgainstTrace = (input: { trace: DesignExecutionTrace; direction: DesignDirection; variant: DesignVariantMetadata }): VerificationFinding[] => {
  const findings: VerificationFinding[] = [], selected = input.direction.selectedRuleIds;
  if (input.variant.recipeId !== input.trace.recipeId || input.variant.recipeId !== input.direction.recipeId) findings.push(hardFinding("visual-variant-recipe-mismatch", "The visual variant recipe does not match the traced direction.", [input.variant.recipeId, input.trace.recipeId, input.direction.recipeId], "Create the variant from the traced direction's selected recipe."));
  if (input.variant.directionPath !== input.trace.directionPath) findings.push(hardFinding("visual-variant-direction-mismatch", "The visual variant does not point to the traced direction artifact.", [input.variant.directionPath, input.trace.directionPath], "Persist the direction path from the material execution trace on every variant."));
  if (!Array.isArray(selected) || input.variant.ruleIds.length !== selected.length || input.variant.ruleIds.some((id, i) => id !== selected[i])) findings.push(hardFinding("visual-variant-rule-selection-mismatch", "The visual variant rule identifiers do not match the traced direction.", [...input.variant.ruleIds, ...(selected ?? [])], "Derive variant ruleIds from the six rule identifiers recorded on the direction before implementation."));
  return findings;
};

export const validateRepairTrace = (input: { request?: BoundedRepairRequest; targetVariantId: string; sourceEvidenceId: string }): VerificationFinding[] =>
  input.request && (input.request.targetVariantId !== input.targetVariantId || input.request.sourceEvidenceId !== input.sourceEvidenceId)
    ? [hardFinding("visual-repair-trace-mismatch", "The bounded repair request is not attached to the traced selected variant and evidence.", [input.request.id, input.request.targetVariantId, input.request.sourceEvidenceId], "Create the repair request from the selected traced variant's initial evidence.")]
    : [];

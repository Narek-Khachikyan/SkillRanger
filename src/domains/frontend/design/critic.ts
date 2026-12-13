import type { VerificationFinding } from "../../../runtime/types.ts";
import type { AiSlopCode, VariantComparisonResult, VisualCriterion, VisualCriticInput, VisualCriticReport, VisualRun, VisualRunEvent } from "./visual-loop-types.ts";
import { aiSlopCodes, legacyAiSlopCodes } from "./visual-loop-types.ts";
import { containsProhibitedCommandLine } from "./command-line-classifier.ts";
import { hasHardFailure, hasOnlyKeys, isRecord, isStringArray, isUnitScore, makeFinding, nonEmpty, sortedUnique } from "./validate-utils.ts";

const criteria: VisualCriterion[] = ["product-specificity", "hierarchy", "composition", "typography", "color-roles", "state-quality", "responsive-transformation", "accessibility", "implementation-coherence", "ai-slop-risk"];
const artDirectionCriteria: VisualCriterion[] = ["product-specificity", "hierarchy", "composition", "typography", "color-roles", "ai-slop-risk"];
const productionIntegrityCriteria: VisualCriterion[] = ["state-quality", "responsive-transformation", "accessibility", "implementation-coherence"];
const axisQualityFloor = 0.60;
const integrityCriterionFloor = 0.50;
const codeShape = /```(?:jsx|tsx|css|html|javascript|typescript)|(?:^|\n)(?:diff --git|@@ |\+\+\+ |--- )|<\/?[a-z][^>]*>|\bclassName\s*=|\b(?:git|npm|pnpm|yarn)\s+(?:add|commit|run)\b/i;
const aiSlopCodeSet = new Set<AiSlopCode>(aiSlopCodes);
const legacyAiSlopCodeSet = new Set<AiSlopCode>(legacyAiSlopCodes);
const criticSchemaVersions = new Set(["1.0", "1.1"]);
const aiSlopSeverities = new Set(["critical", "high", "medium", "low"]);

const hardFinding = (code: string, message: string, remediation: string, evidence: string[] = [], affectedSurface?: string) =>
  makeFinding("frontend.visual-critic", code, "high", "hard", message, remediation, evidence, `${code}:${evidence.join(",") || "report"}`, affectedSurface);

const mismatchEvidence = (expected: string[], actual: string[]) => {
  const counts = (list: string[]) => list.reduce((m, v) => m.set(v, (m.get(v) ?? 0) + 1), new Map<string, number>());
  const exp = counts(expected), act = counts(actual);
  return sortedUnique([...exp.keys(), ...act.keys()].filter((v) => exp.get(v) !== act.get(v)));
};

const reportStrings = (value: unknown, seen = new Set<object>()): string[] => {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null || seen.has(value)) return [];
  seen.add(value);
  return (Array.isArray(value) ? value : Object.values(value)).flatMap((entry) => reportStrings(entry, seen));
};

const validAiSlopEntry = (e: unknown) =>
  isRecord(e) && hasOnlyKeys(e, ["code", "severity", "evidence", "explanation"])
  && nonEmpty(e.code) && aiSlopCodeSet.has(e.code as AiSlopCode)
  && typeof e.severity === "string" && aiSlopSeverities.has(e.severity) && nonEmpty(e.evidence) && nonEmpty(e.explanation);

const validFinding = (v: unknown): v is VerificationFinding =>
  isRecord(v) && hasOnlyKeys(v, ["id", "code", "source", "severity", "gate", "message", "evidence", "affectedSurface", "remediation", "autofixable"])
  && ["id", "code", "source", "message", "remediation"].every((k) => nonEmpty(v[k]))
  && ["critical", "high", "medium", "low", "info"].includes(String(v.severity))
  && (v.gate === "hard" || v.gate === "soft") && isStringArray(v.evidence, true) && v.evidence.length > 0
  && (v.affectedSurface === undefined || nonEmpty(v.affectedSurface)) && typeof v.autofixable === "boolean";

const validReportContract = (v: unknown): v is VisualCriticReport => {
  if (!isRecord(v) || !hasOnlyKeys(v, ["schemaVersion", "id", "generatorActorId", "criticActorId", "candidateVariantIds", "evidenceIds", "comparisons", "outcome", "selectedVariantId", "repairFindings", "confidence", "residualUncertainty", "containsImplementationCode"])) return false;
  if (typeof v.schemaVersion !== "string" || !criticSchemaVersions.has(v.schemaVersion)
    || !nonEmpty(v.id) || !nonEmpty(v.generatorActorId) || !nonEmpty(v.criticActorId)
    || !isStringArray(v.candidateVariantIds, true) || v.candidateVariantIds.length === 0 || new Set(v.candidateVariantIds).size !== v.candidateVariantIds.length
    || !isStringArray(v.evidenceIds, true) || v.evidenceIds.length === 0 || new Set(v.evidenceIds).size !== v.evidenceIds.length
    || !Array.isArray(v.comparisons) || v.comparisons.length === 0
    || !Array.isArray(v.repairFindings) || !v.repairFindings.every(validFinding)
    || !isStringArray(v.residualUncertainty, true) || !isUnitScore(v.confidence) || typeof v.containsImplementationCode !== "boolean") return false;
  return v.comparisons.every((c) => isRecord(c) && hasOnlyKeys(c, ["variantId", "scores", "strengths", "weaknesses", "aiSlopFindings"])
    && nonEmpty(c.variantId) && isRecord(c.scores) && isStringArray(c.strengths, true) && isStringArray(c.weaknesses, true) && Array.isArray(c.aiSlopFindings)
    && hasOnlyKeys(c.scores, criteria) && criteria.every((k) => Object.hasOwn(c.scores as Record<string, unknown>, k) && isUnitScore((c.scores as Record<string, unknown>)[k]))
    && c.aiSlopFindings.every(validAiSlopEntry));
};

export const createVisualCriticInput = (input: Omit<VisualCriticInput, "schemaVersion"> & { schemaVersion?: "1.0" }): VisualCriticInput => {
  if (!nonEmpty(input.policyId) || !nonEmpty(input.generatorActorId) || !nonEmpty(input.criticActorId) || !Array.isArray(input.candidates) || input.candidates.length === 0) {
    throw new Error("Visual critic input requires non-empty policy, actors, and candidates.");
  }
  if (input.generatorActorId === input.criticActorId) throw new Error("Visual comparison requires distinct generator and critic actor IDs for host-attested actor separation.");
  const variantIds = new Set<string>(), evidenceIds = new Set<string>();
  for (const c of input.candidates) {
    if (!isRecord(c) || !nonEmpty(c.variantId) || !nonEmpty(c.directionPath) || !nonEmpty(c.evidenceId) || !isStringArray(c.screenshotPaths, true) || c.screenshotPaths.length === 0) {
      throw new Error("Visual critic input candidates require non-empty variantId, directionPath, evidenceId, and screenshotPaths.");
    }
    if (!hasOnlyKeys(c, ["variantId", "directionPath", "evidenceId", "screenshotPaths"])) throw new Error("Visual critic input candidate contains a schema-forbidden field.");
    if (variantIds.has(c.variantId) || evidenceIds.has(c.evidenceId)) throw new Error("Visual critic input candidate variantId and evidenceId values must be unique.");
    variantIds.add(c.variantId); evidenceIds.add(c.evidenceId);
  }
  return { schemaVersion: "1.0", policyId: input.policyId, generatorActorId: input.generatorActorId, criticActorId: input.criticActorId, candidates: input.candidates.map((c) => ({ ...c, screenshotPaths: [...c.screenshotPaths] })) };
};

const commonReportChecks = (input: VisualCriticInput, report: Record<string, unknown>): VerificationFinding[] => {
  const findings: VerificationFinding[] = [];
  const candidateIds = input.candidates.map(({ variantId }) => variantId);
  const evidenceIds = input.candidates.map(({ evidenceId }) => evidenceId);
  if (Array.isArray(report.candidateVariantIds)) {
    const m = mismatchEvidence(candidateIds, report.candidateVariantIds.filter((id): id is string => typeof id === "string"));
    if (m.length > 0) findings.push(hardFinding("critic-candidate-mismatch", "The report candidate set does not match the supplied variants.", "Compare every supplied candidate exactly once and do not add candidates.", m));
  }
  if (Array.isArray(report.evidenceIds)) {
    const m = mismatchEvidence(evidenceIds, report.evidenceIds.filter((id): id is string => typeof id === "string"));
    if (m.length > 0) findings.push(hardFinding("critic-evidence-mismatch", "The report evidence set does not match the supplied evidence.", "Reference every supplied evidence id exactly once and do not add evidence ids.", m));
  }
  if (report.outcome !== "selected" && report.outcome !== "no-acceptable-variant") {
    findings.push(hardFinding("critic-outcome-invalid", "The visual critic report outcome is invalid.", "Use selected or no-acceptable-variant as the report outcome."));
  }
  if (Array.isArray(report.comparisons)) {
    for (const candidateId of sortedUnique(candidateIds)) {
      if (report.comparisons.filter((c) => isRecord(c) && c.variantId === candidateId).length !== 1) {
        findings.push(hardFinding("critic-comparison-missing", `Candidate ${candidateId} must have exactly one comparison.`, "Supply exactly one complete scorecard for every candidate.", [candidateId]));
      }
    }
  }
  return findings;
};

export const validateVisualCriticReport = (input: VisualCriticInput, report: unknown): VerificationFinding[] => {
  if (!validReportContract(report)) {
    const invalid = [hardFinding("critic-report-invalid", "The visual critic report does not satisfy the complete required contract.", "Provide every required report field, array, comparison scorecard, and verification finding in its published shape.")];
    if (!isRecord(report)) return invalid;
    invalid.push(...commonReportChecks(input, report));
    if (!criticSchemaVersions.has(String(report.schemaVersion))) invalid.push(hardFinding("critic-schema-version", "The visual critic report schemaVersion must be 1.0 or 1.1.", "Regenerate the report with schemaVersion 1.1, or keep 1.0 only for legacy 9-code reports."));
    if (!isUnitScore(report.confidence)) invalid.push(hardFinding("critic-confidence-invalid", "The visual critic confidence must be a finite number between 0 and 1.", "Provide a finite confidence score from 0 through 1."));
    if (Array.isArray(report.comparisons)) {
      if (report.comparisons.some((c) => !isRecord(c) || !Array.isArray(c.aiSlopFindings) || c.aiSlopFindings.some((e) => !validAiSlopEntry(e)))) {
        invalid.push(hardFinding("critic-ai-slop-finding-invalid", "A comparison has a malformed AI-slop finding collection.", "Provide aiSlopFindings as a valid array of complete findings."));
      }
      for (const c of report.comparisons) {
        if (!isRecord(c) || !isRecord(c.scores)) continue;
        for (const k of criteria) {
          if (!Object.hasOwn(c.scores, k)) invalid.push(hardFinding("critic-criterion-missing", `A comparison is missing ${k}.`, "Score every required visual criterion.", [k]));
          else if (!isUnitScore(c.scores[k])) invalid.push(hardFinding("critic-score-invalid", `A comparison has an invalid ${k} score.`, "Use a finite score between 0 and 1 for every criterion.", [k]));
        }
      }
    }
    return invalid;
  }

  const findings = commonReportChecks(input, report as unknown as Record<string, unknown>);
  const candidateIds = input.candidates.map(({ variantId }) => variantId);
  if (report.generatorActorId === report.criticActorId) findings.push(hardFinding("critic-not-independent", "The visual critic report lacks host-attested actor separation.", "Provide distinct generator and critic actor IDs. This attests host-reported separation; it does not technically prove independent execution.", [report.criticActorId]));
  if (report.generatorActorId !== input.generatorActorId || report.criticActorId !== input.criticActorId) findings.push(hardFinding("critic-actor-mismatch", "The report actor identities do not match the critic input.", "Regenerate the report with the actor identities supplied in the critic input.", sortedUnique([report.generatorActorId, report.criticActorId])));
  const unexpected = sortedUnique(report.comparisons.map((c) => c.variantId).filter((id) => !candidateIds.includes(id)));
  if (unexpected.length > 0) findings.push(hardFinding("critic-comparison-invalid", "The report contains comparisons for candidates outside the supplied set.", "Remove comparisons that do not correspond to a supplied candidate.", unexpected));
  if ((report.selectedVariantId !== undefined && !candidateIds.includes(report.selectedVariantId)) || (report.outcome === "selected" && report.selectedVariantId === undefined) || (report.outcome === "no-acceptable-variant" && report.selectedVariantId !== undefined)) {
    findings.push(hardFinding("critic-selection-invalid", "The selected variant is inconsistent with the supplied candidates or report outcome.", "Select one supplied candidate for a selected outcome, or omit selection for no acceptable variant.", report.selectedVariantId === undefined ? [] : [report.selectedVariantId]));
  }

  const candidateById = new Map(input.candidates.map((c) => [c.variantId, c]));
  for (const c of report.comparisons) {
    const cand = candidateById.get(c.variantId);
    const variantEv = new Set(cand ? [cand.evidenceId, ...cand.screenshotPaths] : []);
    const badEv: string[] = [];
    for (const [idx, e] of c.aiSlopFindings.entries()) {
      if (report.schemaVersion === "1.0" && !legacyAiSlopCodeSet.has(e.code)) {
        findings.push(hardFinding("critic-ai-slop-vocabulary", `Comparison ${c.variantId} uses code ${e.code}, which is not in the frozen version-1.0 vocabulary.`, "Bump the report to schemaVersion 1.1 to use the expanded 16-code set; version-1.0 reports stay on their original 9 codes.", [c.variantId, String(idx), e.code], c.variantId));
      } else if (!variantEv.has(e.evidence)) badEv.push(e.evidence);
    }
    if (badEv.length > 0) findings.push(hardFinding("critic-ai-slop-evidence-invalid", `AI-slop findings for ${c.variantId} must point to that variant's supplied evidence.`, "Reference the enclosing variant's evidence id or one of its screenshot paths.", sortedUnique(badEv), c.variantId));
  }

  const strings = reportStrings(report);
  if (report.containsImplementationCode !== false || strings.some((v) => codeShape.test(v))) findings.push(hardFinding("critic-code-output", "The critic report contains implementation code or code-shaped instructions.", "Return code-free visual analysis and leave implementation to the generator."));
  if (strings.some(containsProhibitedCommandLine)) findings.push(hardFinding("critic-shell-output", "The critic report contains a shell command or command pipeline.", "Return visual analysis only; do not include executable shell instructions."));
  return findings;
};

export const visualCriticQualityFloorFindings = (report: VisualCriticReport, evidenceId: string): VerificationFinding[] => {
  if (report.outcome !== "selected" || report.selectedVariantId === undefined) return [];
  const selectedId = report.selectedVariantId;
  const comparisons = report.comparisons.filter(({ variantId }) => variantId === selectedId);
  if (comparisons.length !== 1) return [hardFinding("critic-selected-comparison-invalid", `Selected variant ${selectedId} must have exactly one comparison scorecard, found ${comparisons.length}.`, "Score the selected variant exactly once in comparisons, or report no-acceptable-variant.", [evidenceId, selectedId], selectedId)];
  const [c] = comparisons;
  const avg = (axis: VisualCriterion[]) => axis.reduce((sum, k) => sum + c.scores[k], 0) / axis.length;
  const artScore = avg(artDirectionCriteria), intScore = avg(productionIntegrityCriteria);
  const failedInt = productionIntegrityCriteria.filter((k) => c.scores[k] < integrityCriterionFloor);
  const ev = [evidenceId, selectedId], findings: VerificationFinding[] = [];
  if (artScore < axisQualityFloor) findings.push(hardFinding("critic-art-direction-below-floor", `Selected variant ${selectedId} has art direction score ${artScore.toFixed(3)} below required floor ${axisQualityFloor.toFixed(2)}.`, `Raise the failed art-direction criteria (${artDirectionCriteria.filter((k) => c.scores[k] < axisQualityFloor).join(", ")}) to the minimum acceptable quality; ai-slop-risk is quality-oriented, where 0 means high risk and 1 means risk absent or well-contained.`, ev, selectedId));
  if (intScore < axisQualityFloor) findings.push(hardFinding("critic-production-integrity-below-floor", `Selected variant ${selectedId} has production integrity score ${intScore.toFixed(3)} below required floor ${axisQualityFloor.toFixed(2)}.`, `Raise the failed production-integrity criteria (${productionIntegrityCriteria.filter((k) => c.scores[k] < axisQualityFloor).join(", ")}) to the minimum acceptable quality.`, ev, selectedId));
  if (failedInt.length > 0) findings.push(hardFinding("critic-integrity-criterion-below-floor", `Selected variant ${selectedId} has production-integrity criteria below required floor ${integrityCriterionFloor.toFixed(2)}: ${failedInt.map((k) => `${k}=${c.scores[k].toFixed(3)}`).join(", ")}.`, `Raise the failed criteria (${failedInt.join(", ")}) to at least ${integrityCriterionFloor.toFixed(2)}.`, [...ev, ...failedInt], selectedId));
  return findings;
};

const qualityFloorFindings = (input: VisualCriticInput, report: VisualCriticReport) => {
  const cand = input.candidates.find(({ variantId }) => variantId === report.selectedVariantId);
  return cand ? visualCriticQualityFloorFindings(report, cand.evidenceId) : [];
};

export const createCritiqueRecordedEvent = (
  run: Pick<VisualRun, "variantIds" | "executionTrace">, input: VisualCriticInput, report: unknown, event: { id: string; at: string },
): Extract<VisualRunEvent, { type: "critique-recorded" }> => {
  if (!isStringArray(run.variantIds, true) || new Set(run.variantIds).size !== run.variantIds.length) throw new Error("Current visual run candidate set must contain unique non-empty variant ids.");
  const runIds = [...run.variantIds].sort(), inputIds = input.candidates.map(({ variantId }) => variantId).sort();
  if (runIds.length !== inputIds.length || runIds.some((id, i) => id !== inputIds[i])) throw new Error("Visual critic input candidate set must exactly match the current visual run variants.");
  if (run.executionTrace && input.candidates.some(({ directionPath }) => directionPath !== run.executionTrace?.directionPath)) throw new Error("Visual critic input candidates must reference the current material execution trace direction.");
  if (validateVisualCriticReport(input, report).length > 0 || !validReportContract(report)) throw new Error("Cannot create a critique event from an invalid visual critic report.");
  if (qualityFloorFindings(input, report).length > 0) throw new Error("Cannot create a critique event for a selected variant below the quality floor.");
  return { type: "critique-recorded", id: event.id, at: event.at, critiqueId: report.id, ...(report.selectedVariantId === undefined ? {} : { selectedVariantId: report.selectedVariantId }), repairFindingCount: report.repairFindings.length };
};

export const compareDesignVariants = (input: VisualCriticInput, report: unknown): VariantComparisonResult => {
  const findings = validateVisualCriticReport(input, report);
  if (hasHardFailure(findings)) return { ok: false, findings };
  const validReport = report as VisualCriticReport;
  findings.push(...qualityFloorFindings(input, validReport));
  if (hasHardFailure(findings)) return { ok: false, findings };
  return { ok: true, ...(validReport.selectedVariantId === undefined ? {} : { selectedVariantId: validReport.selectedVariantId }), findings, report: validReport };
};

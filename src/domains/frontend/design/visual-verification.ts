import { statSync } from "node:fs";
import { createVerificationReport } from "../../../runtime/verification.ts";
import type { VerificationFinding } from "../../../runtime/types.ts";
import type { BoundedRepairRequest, DesignExecutionPolicy } from "./policy-types.ts";
import { isValidStateSynchronization, type UiCheckResult, type UiEvidenceBundle } from "./evidence-types.ts";
import { visualCriticQualityFloorFindings } from "./critic.ts";
import type { LoadedRecipeExamplePack } from "./example-types.ts";
import { validateDesignVariantAgainstTrace, validateMaterialVisualExecution, validateRepairTrace, type DesignExecutionTrace } from "./execution-trace.ts";
import type { DesignBrief, DesignDirection, DesignValidationResult } from "./types.ts";
import type { DesignVariantMetadata, VisualCriticReport, VisualRun, VisualRunState } from "./visual-loop-types.ts";
import { assertValidVisualRunSnapshot, digestDesignExecutionPolicy } from "./visual-loop.ts";
import { interpretUiEvidenceBundle } from "./ui-evidence.ts";
import { validateDesignBrief, validateDesignDirection } from "./validation.ts";
import { hasHardFailure, makeFinding } from "./validate-utils.ts";

const artifactIsNonEmptyFile = (p: string) => { try { const s = statSync(p); return s.isFile() && s.size > 0; } catch { return false; } };
const hardFinding = (code: string, message: string, evidence: string[], remediation: string, affectedSurface?: string) =>
  makeFinding("frontend.visual-verifier", code, "high", "hard", message, remediation, evidence, `${code}:${affectedSurface ?? evidence[0] ?? "visual-run"}`, affectedSurface);
const checkFinding = (c: UiCheckResult): VerificationFinding => ({
  id: `${c.code}:${c.viewport}:${c.state}:${c.locator}`, code: c.code, source: "frontend.ui-evidence", severity: c.severity, gate: c.gate,
  message: `${c.code} at ${c.viewport}px in ${c.state}: measured ${c.measured ?? "failure present"}; expected ${c.expected}.`,
  evidence: c.evidence, affectedSurface: `${c.viewport}px:${c.state}:${c.locator}`, remediation: c.remediation, autofixable: false,
});

const validateFinalLifecycle = (input: {
  policy: DesignExecutionPolicy; visualRun: VisualRun; variant: DesignVariantMetadata;
  initialEvidence: UiEvidenceBundle; recheckEvidence: UiEvidenceBundle; criticReport: VisualCriticReport; boundedRepairRequest?: BoundedRepairRequest;
}) => {
  const issues: string[] = [];
  const { visualRun: run, policy, variant, initialEvidence, recheckEvidence, criticReport, boundedRepairRequest: repair } = input;
  try { assertValidVisualRunSnapshot(run, policy); } catch (e) {
    const msg = e instanceof Error ? e.message : "invalid visual run snapshot";
    if (!msg.includes("recheck evidence must be present and fresh")) issues.push(msg);
  }
  const states = run.history.map(({ state }) => state);
  const usesRepair = policy.profile === "constrained" || criticReport.repairFindings.length > 0 || states.includes("repair-requested") || states.includes("repaired");
  const expected: VisualRunState[] = ["policy-resolved", "directions-valid", "implemented", "initial-evidence-captured", "critiqued", ...(usesRepair ? ["repair-requested", "repaired"] as VisualRunState[] : ["no-repair-needed"] as VisualRunState[]), "recheck-evidence-captured", "final-audited"];
  if (run.policyDigest !== digestDesignExecutionPolicy(policy)) issues.push("policy digest mismatch");
  if (states.length !== expected.length || states.some((s, i) => s !== expected[i])) issues.push(`history must be ${expected.join(" -> ")}`);
  if (run.history.slice(1).some(({ eventId }) => !eventId)) issues.push("transition history event id missing");
  if (run.history.some((e, i) => i > 0 && Date.parse(e.at) < Date.parse(run.history[i - 1].at))) issues.push("history timestamps are not monotonic");
  if (run.variantIds.length !== policy.variantLimit || !run.variantIds.includes(variant.id)) issues.push("variant set does not match policy");
  const implIds = run.artifacts.implementations?.map(({ variantId }) => variantId) ?? [];
  if (implIds.length !== run.variantIds.length || !implIds.every((id) => run.variantIds.includes(id))) issues.push("implementation artifacts do not cover variants");
  if (run.artifacts.initialEvidenceId !== initialEvidence.id || run.artifacts.critiqueId !== criticReport.id || run.artifacts.recheckEvidenceId !== recheckEvidence.id || !run.artifacts.finalAuditReportPath) issues.push("lifecycle artifact identity mismatch");
  if (run.critiqueRepairFindingCount !== criticReport.repairFindings.length) issues.push("critic repair finding count mismatch");
  if (usesRepair) { if (!repair || run.artifacts.repairId !== repair.id || !run.artifacts.repairImplementationArtifact) issues.push("completed bounded repair path missing"); }
  else if (repair || run.artifacts.repairId || run.artifacts.repairImplementationArtifact) issues.push("unexpected repair artifacts");
  return issues;
};

const evidenceMatrixIssues = (label: "initial" | "recheck", bundle: UiEvidenceBundle, policy: DesignExecutionPolicy) => {
  const valid = bundle.captures.filter(({ viewport, state, screenshotPath, observation: o }) =>
    o.viewport.width === viewport.width && o.viewport.height === viewport.height && o.state === state && o.route === bundle.route && o.screenshotPath === screenshotPath);
  const matrix = new Set(valid.map(({ viewport, state }) => `${viewport.width}::${state}`));
  const issues: string[] = [];
  if (policy.requiredStates.length === 0 || policy.requiredStates.some((s) => s.trim() === "")) issues.push(`${label}:at least one non-empty required state is required`);
  if (bundle.captures.length === 0) issues.push(`${label}:no captures`);
  issues.push(...policy.requiredViewports.flatMap((vp) => policy.requiredStates.filter((s) => !matrix.has(`${vp}::${s}`)).map((s) => `${label}:${vp}px:${s}`)));
  if (bundle.requiredViewports.length !== policy.requiredViewports.length || bundle.requiredViewports.some((vp, i) => vp !== policy.requiredViewports[i]) || !policy.requiredStates.every((s) => bundle.requiredStates.includes(s))) issues.push(`${label}:required matrix metadata mismatch`);
  if (valid.length !== bundle.captures.length) issues.push(`${label}:capture observation identity mismatch`);
  if (!bundle.captures.every(({ stateSynchronization }) => isValidStateSynchronization(stateSynchronization))) issues.push(`${label}:capture state synchronization missing or malformed`);
  if (!bundle.captures.every(({ stateRendered }) => typeof stateRendered === "boolean")) issues.push(`${label}:capture rendered-state evidence missing or malformed`);
  return issues;
};

const traceKeys = ["schemaVersion", "id", "directionPath", "directionDigest", "recipeId", "examplePackPath", "examplePackDigest", "ruleSelectionDigest"] as const;

export const verifyVisualResult = (input: {
  workflowId: string; policy: DesignExecutionPolicy; visualRun: VisualRun; variant: DesignVariantMetadata;
  brief: DesignBrief; direction: DesignDirection; initialEvidence: UiEvidenceBundle; recheckEvidence: UiEvidenceBundle;
  criticReport: VisualCriticReport; boundedRepairRequest?: BoundedRepairRequest; boundedRepairFindings: VerificationFinding[];
  examplePack?: LoadedRecipeExamplePack; executionTrace?: DesignExecutionTrace; artifactExists?: (filePath: string) => boolean;
}): DesignValidationResult => {
  const selectedId = input.variant.id, trace = input.visualRun.executionTrace;
  const findings: VerificationFinding[] = [
    ...validateDesignBrief(input.brief),
    ...validateDesignDirection(input.brief, input.direction),
    ...validateMaterialVisualExecution({ brief: input.brief, direction: input.direction, examplePack: input.examplePack, policy: input.policy, trace }),
  ];

  if (!trace) {
    findings.push(hardFinding("visual-run-trace-missing", "The material execution trace is not persisted on the visual run.", [selectedId], "Persist the immutable design execution trace on the visual run before implementation and verification.", selectedId));
  } else {
    if (input.executionTrace && traceKeys.some((k) => input.executionTrace![k] !== trace[k])) {
      findings.push(hardFinding("visual-execution-trace-mismatch", "The supplied execution trace does not match the trace persisted on the visual run.", [input.executionTrace.id, trace.id], "Verify the visual run and every downstream artifact against one immutable execution trace.", selectedId));
    }
    try { findings.push(...validateDesignVariantAgainstTrace({ trace, direction: input.direction, variant: input.variant })); }
    catch (e) { findings.push(hardFinding("visual-variant-trace-invalid", "The selected visual variant cannot be checked against the execution trace.", [e instanceof Error ? e.message : String(e)], "Persist a complete variant metadata record derived from the traced direction.", selectedId)); }
    const candIds = Array.isArray(input.criticReport.candidateVariantIds) ? input.criticReport.candidateVariantIds : [];
    const expIds = input.visualRun.variantIds;
    if (candIds.length !== expIds.length || expIds.some((id) => !candIds.includes(id))) {
      findings.push(hardFinding("visual-critic-trace-mismatch", "The critic report does not cover exactly the variants in the traced visual run.", [...candIds, ...expIds], "Run the independent critic against every variant recorded by the traced visual run.", selectedId));
    }
    findings.push(...validateRepairTrace({ request: input.boundedRepairRequest, targetVariantId: selectedId, sourceEvidenceId: input.initialEvidence.id }));
  }

  if (input.visualRun.state !== "final-audited") findings.push(hardFinding("visual-run-not-final-audited", "The visual run has not completed final audit.", [input.visualRun.state], "Complete critique, any bounded repair, fresh recheck evidence, and final audit before verification."));
  const lifecycleIssues = validateFinalLifecycle(input);
  if (lifecycleIssues.length > 0) findings.push(hardFinding("visual-run-lifecycle-invalid", "The visual run history does not prove the complete ordered critique and correction lifecycle.", lifecycleIssues, "Rebuild the run through validated state-machine transitions and persist every required artifact.", selectedId));
  if (input.visualRun.selectedVariantId !== selectedId) findings.push(hardFinding("visual-selected-variant-mismatch", "The final run selection does not match the supplied variant.", [input.visualRun.selectedVariantId ?? "unselected", selectedId], "Verify the variant selected by the visual run.", selectedId));
  if (input.criticReport.generatorActorId === input.criticReport.criticActorId || input.criticReport.generatorActorId !== input.variant.generatorActorId || input.criticReport.outcome !== "selected" || input.criticReport.selectedVariantId !== selectedId || input.visualRun.artifacts.critiqueId !== input.criticReport.id) {
    findings.push(hardFinding("visual-critic-selection-invalid", "A critic with host-attested actor separation did not select the final variant with matching artifact identity.", [input.criticReport.id, input.criticReport.generatorActorId, input.criticReport.criticActorId], "Use distinct host-reported producer and critic actor IDs, run the critic against initial evidence, and persist its selected variant.", selectedId));
  }
  findings.push(...visualCriticQualityFloorFindings(input.criticReport, input.initialEvidence.id));
  if (input.initialEvidence.id === input.recheckEvidence.id) findings.push(hardFinding("visual-evidence-stale", "Initial and recheck evidence use the same immutable evidence id.", [input.initialEvidence.id], "Capture a new evidence bundle after correction.", selectedId));
  if (input.initialEvidence.variantId !== selectedId || input.recheckEvidence.variantId !== selectedId || input.visualRun.artifacts.initialEvidenceId !== input.initialEvidence.id || input.visualRun.artifacts.recheckEvidenceId !== input.recheckEvidence.id || !input.variant.evidenceIds.includes(input.initialEvidence.id) || !input.variant.evidenceIds.includes(input.recheckEvidence.id) || !input.criticReport.evidenceIds.includes(input.initialEvidence.id)) {
    findings.push(hardFinding("visual-variant-evidence-mismatch", "Evidence or lifecycle artifact identity does not match the selected variant.", [input.initialEvidence.id, input.recheckEvidence.id, input.initialEvidence.variantId, input.recheckEvidence.variantId], "Bind initial and recheck bundles to the selected variant and persist the same ids in the visual run.", selectedId));
  }
  if (input.initialEvidence.sourceIdentity === input.recheckEvidence.sourceIdentity) findings.push(hardFinding("visual-evidence-source-stale", "Recheck evidence has the same source identity as initial evidence.", [input.initialEvidence.sourceIdentity], "Capture the corrected implementation from a new source identity.", selectedId));

  const initInterp = interpretUiEvidenceBundle({ bundle: input.initialEvidence, requireMechanical: true });
  const recInterp = interpretUiEvidenceBundle({ bundle: input.recheckEvidence, requireMechanical: true });
  const missingMatrix = [...evidenceMatrixIssues("initial", input.initialEvidence, input.policy), ...evidenceMatrixIssues("recheck", input.recheckEvidence, input.policy), ...initInterp.issues.map((i) => `initial:${i}`), ...recInterp.issues.map((i) => `recheck:${i}`)];
  if (missingMatrix.length > 0) findings.push(hardFinding("visual-evidence-matrix-incomplete", "Initial or fresh evidence does not cover the complete required viewport and state matrix.", missingMatrix, "Capture every required state at 390px, 768px, and 1440px before critique and after correction.", input.recheckEvidence.route));

  const artifactExists = input.artifactExists ?? artifactIsNonEmptyFile;
  const missingShots = [input.initialEvidence, input.recheckEvidence].flatMap((b) => b.captures.filter(({ screenshotPath }) => !artifactExists(screenshotPath)).map(({ screenshotPath }) => screenshotPath));
  if (missingShots.length > 0) findings.push(hardFinding("visual-screenshot-missing", "An initial or recheck screenshot is missing or empty.", [...new Set(missingShots)], "Create every non-empty screenshot for both evidence captures.", input.recheckEvidence.route));
  if (input.boundedRepairRequest && (input.boundedRepairRequest.targetVariantId !== selectedId || input.boundedRepairRequest.sourceEvidenceId !== input.initialEvidence.id || input.visualRun.artifacts.repairId !== input.boundedRepairRequest.id)) {
    findings.push(hardFinding("visual-repair-artifact-mismatch", "The bounded repair request is not bound to the selected variant and initial evidence.", [input.boundedRepairRequest.id], "Use the persisted bounded repair request for this variant and evidence cycle.", selectedId));
  }
  findings.push(...input.boundedRepairFindings, ...recInterp.captures.flatMap(({ interpretation }) => interpretation.checks.map(checkFinding)));

  const caps = new Set(input.recheckEvidence.adapterCapabilities), capabilityStatus = caps.has("browser") && caps.has("screenshots") ? "ready" : "degraded";
  const report = createVerificationReport({
    domain: "frontend", workflowId: input.workflowId, iteration: input.recheckEvidence.iteration, capabilityStatus, executionStatus: "implemented", verificationStatus: hasHardFailure(findings) ? "failed" : "passed", findings,
    evidence: [
      ...(trace ? [{ kind: "design-execution-trace", path: trace.directionPath, description: `Design execution trace ${trace.id}` }, { kind: "worked-example-pack", path: trace.examplePackPath, description: `Worked example pack for ${trace.recipeId}` }] : []),
      ...input.recheckEvidence.captures.flatMap((c) => artifactExists(c.screenshotPath) ? [{ kind: "screenshot", path: c.screenshotPath, description: `${input.recheckEvidence.route} at ${c.viewport.width}px in ${c.state}` }] : []),
      { kind: "visual-critique", description: `Critique ${input.criticReport.id} with host-attested actor separation` },
      ...(input.boundedRepairRequest ? [{ kind: "bounded-repair", description: `Repair ${input.boundedRepairRequest.id}` }] : []),
      { kind: "ui-evidence", path: `.design/evidence/${input.initialEvidence.id}/bundle.json`, description: `Initial evidence ${input.initialEvidence.id}` },
      { kind: "ui-evidence", path: `.design/evidence/${input.recheckEvidence.id}/bundle.json`, description: `Recheck evidence ${input.recheckEvidence.id}` },
    ],
    residualRisks: capabilityStatus === "ready" ? input.criticReport.residualUncertainty : ["Browser and screenshot adapter capabilities were not both reported.", ...input.criticReport.residualUncertainty],
  });
  return { findings, report };
};

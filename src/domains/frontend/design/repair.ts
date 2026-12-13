import { normalizeFindings } from "../../../runtime/verification.ts";
import type { VerificationFinding, VerificationReport } from "../../../runtime/types.ts";
import type { BoundedRepairRequest, DesignChangeCategory, DesignExecutionPolicy, ProtectedInvariant, RepairPassCriterion } from "./policy-types.ts";
import { makeFinding, sortedUnique } from "./validate-utils.ts";

const evidenceKindsFor = (code: string): RepairPassCriterion["evidenceKinds"] =>
  /overflow|overlap|focus|contrast|touch|keyboard|motion/.test(code) ? ["screenshot", "browser-check"]
    : /spacing|color|radii|shadow|card|typography|measure|transition|easing/.test(code) ? ["screenshot", "mechanical-check"]
    : ["test"];

const completionFinding = (code: string, message: string, evidence: string[], remediation: string) =>
  makeFinding("frontend.bounded-repair", code, "high", "hard", message, remediation, evidence);

const severityRank: Record<VerificationFinding["severity"], number> = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };

export const createBoundedRepairRequest = (input: {
  id: string;
  policy: DesignExecutionPolicy;
  report: VerificationReport;
  targetVariantId: string;
  sourceEvidenceId: string;
  allowedFiles: string[];
  allowedChanges: DesignChangeCategory[];
  protectedInvariants: ProtectedInvariant[];
}): BoundedRepairRequest => {
  const stopReason = input.report.outcome === "blocked" ? "blocked"
    : input.report.iteration >= input.policy.maxRepairIterations ? "iteration-limit" : undefined;
  const findings = normalizeFindings(input.report.findings);
  return {
    schemaVersion: "1.0",
    id: input.id,
    workflowId: input.report.workflowId,
    targetVariantId: input.targetVariantId,
    sourceEvidenceId: input.sourceEvidenceId,
    iteration: input.report.iteration + (stopReason ? 0 : 1),
    maxIterations: input.policy.maxRepairIterations,
    ...(stopReason ? { stopReason } : {}),
    findings,
    allowedFiles: sortedUnique(input.allowedFiles),
    allowedChanges: [...new Set(input.allowedChanges)],
    protectedInvariants: input.protectedInvariants,
    passCriteria: findings.map((f) => ({
      findingId: f.id,
      code: f.code,
      expected: `No critical or high ${f.code} finding remains on ${f.affectedSurface ?? "global"}.`,
      evidenceKinds: evidenceKindsFor(f.code),
    })),
  };
};

export const validateBoundedRepairCompletion = (input: {
  request: BoundedRepairRequest;
  recheckReport: VerificationReport;
  recheckEvidenceId: string;
  changedFiles: string[];
  appliedChanges: DesignChangeCategory[];
  violatedInvariants: string[];
}): VerificationFinding[] => {
  const findings: VerificationFinding[] = [];
  const sourceIds = new Set(input.request.findings.map((f) => f.id));
  const minRank = Math.min(...input.request.findings.map((f) => severityRank[f.severity]));
  if (input.request.findings.length === 0) {
    findings.push(completionFinding("repair-source-findings-missing", "Bounded repair completion requires at least one source finding.", [input.request.id], "Create the repair request from one or more source verification findings."));
  }
  if (input.recheckEvidenceId === input.request.sourceEvidenceId) {
    findings.push(completionFinding("repair-evidence-stale", "Repair completion must use evidence different from the source evidence.", [input.recheckEvidenceId], "Run a fresh verification check and attach new evidence."));
  }
  const outOfScopeFiles = sortedUnique(input.changedFiles.filter((f) => !input.request.allowedFiles.includes(f)));
  if (outOfScopeFiles.length > 0) {
    findings.push(completionFinding("repair-file-scope-violation", "Repair changed files outside the approved file scope.", outOfScopeFiles, "Revert unrelated file changes or add them to the approved repair scope."));
  }
  const outOfScopeChanges = [...new Set(input.appliedChanges.filter((c) => !input.request.allowedChanges.includes(c)))];
  if (outOfScopeChanges.length > 0) {
    findings.push(completionFinding("repair-change-scope-violation", "Repair applied change categories outside the approved semantic scope.", outOfScopeChanges, "Revert out-of-scope changes or obtain an expanded repair request."));
  }
  const protectedDescs = new Set(input.request.protectedInvariants.map((i) => i.description));
  const violated = sortedUnique(input.violatedInvariants.filter((i) => protectedDescs.has(i)));
  if (violated.length > 0) {
    findings.push(completionFinding("repair-protected-invariant-violation", "Repair violated a protected invariant.", violated, "Restore every protected invariant before completing the repair."));
  }
  const unresolved = input.recheckReport.findings.filter((f) => sourceIds.has(f.id) && (f.severity === "critical" || f.severity === "high"));
  if (unresolved.length > 0) {
    findings.push(completionFinding("repair-targeted-finding-unresolved", "A targeted critical or high finding remains after repair.", unresolved.map((f) => f.id), "Resolve every targeted critical or high finding and recheck the result."));
  }
  const regressions = input.recheckReport.findings.filter((f) => !sourceIds.has(f.id) && severityRank[f.severity] >= minRank);
  if (regressions.length > 0) {
    findings.push(completionFinding("repair-regression", "Repair introduced a new regression at or above the repair severity baseline.", regressions.map((f) => f.id), "Resolve introduced equal-or-higher-severity regressions before completing the repair."));
  }
  return findings;
};

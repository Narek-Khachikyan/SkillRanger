import type {
  CapabilityStatus, ExecutionStatus, RepairRequest, ResultVerificationStatus,
  VerificationFinding, VerificationOutcome, VerificationReport,
} from "./types.ts";

const severityRank: Record<VerificationFinding["severity"], number> = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
const isHardFailure = (f: VerificationFinding) => f.gate === "hard" && (f.severity === "critical" || f.severity === "high");
const assertMaxIterations = (n: number) => { if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error("maxIterations must be an integer from 1 to 5"); };

export const normalizeFindings = (findings: VerificationFinding[]) => {
  const byFp = new Map<string, VerificationFinding>();
  for (const f of findings) {
    const fp = `${f.code}::${f.affectedSurface ?? "global"}::${f.message}`, cur = byFp.get(fp);
    if (!cur || severityRank[f.severity] < severityRank[cur.severity]) byFp.set(fp, f);
  }
  return [...byFp.values()].sort((a, b) => severityRank[a.severity] - severityRank[b.severity] || a.code.localeCompare(b.code));
};

export const resolveVerificationOutcome = (input: {
  capabilityStatus: CapabilityStatus; executionStatus: ExecutionStatus; verificationStatus: ResultVerificationStatus; findings: VerificationFinding[];
}): VerificationOutcome => {
  if (input.executionStatus === "blocked") return "blocked";
  if (input.executionStatus === "failed" || input.findings.some(isHardFailure) || input.verificationStatus === "failed") return "failed";
  if (input.capabilityStatus !== "ready" || input.verificationStatus === "not-run" || input.verificationStatus === "partial") return "implemented-unverified";
  return "verified";
};

export const createVerificationReport = (input: {
  domain: string; workflowId: string; iteration?: number; capabilityStatus: CapabilityStatus;
  executionStatus: ExecutionStatus; verificationStatus: ResultVerificationStatus;
  findings?: VerificationFinding[]; evidence?: VerificationReport["evidence"]; residualRisks?: string[];
}): VerificationReport => {
  const findings = normalizeFindings(input.findings ?? []);
  return {
    schemaVersion: "1.0", domain: input.domain, workflowId: input.workflowId, iteration: input.iteration ?? 0,
    capabilityStatus: input.capabilityStatus, executionStatus: input.executionStatus, verificationStatus: input.verificationStatus,
    outcome: resolveVerificationOutcome({ ...input, findings }), findings,
    gates: {
      hardPassed: !findings.some(isHardFailure),
      criticalFindings: findings.filter((f) => f.severity === "critical").length,
      highFindings: findings.filter((f) => f.severity === "high").length,
    },
    evidence: input.evidence ?? [], residualRisks: input.residualRisks ?? [],
  };
};

export const createRepairRequest = (report: VerificationReport, maxIterations: number): RepairRequest => {
  assertMaxIterations(maxIterations);
  const prioritized = [...report.findings.filter((f) => f.gate === "hard"), ...report.findings.filter((f) => f.gate === "soft")];
  const stopReason = report.outcome === "blocked" ? "blocked" as const
    : report.gates.hardPassed ? "hard-gates-passed" as const : report.iteration >= maxIterations ? "iteration-limit" as const : undefined;
  return {
    schemaVersion: "1.0", workflowId: report.workflowId, iteration: report.iteration + (stopReason ? 0 : 1), maxIterations,
    ...(stopReason ? { stopReason } : {}), findings: prioritized,
    instructions: stopReason ? [] : prioritized.map((f) => `${f.code}: ${f.remediation} Preserve approved direction and unrelated behavior.`),
  };
};

export const executeRepairLoop = async <T>(options: {
  initial: T; maxIterations: number; validate(value: T, iteration: number): Promise<VerificationReport>; repair(value: T, request: RepairRequest): Promise<T>;
}) => {
  assertMaxIterations(options.maxIterations);
  let value = options.initial;
  const reports: VerificationReport[] = [];
  for (let iteration = 0; iteration <= options.maxIterations; iteration += 1) {
    const report = await options.validate(value, iteration);
    reports.push(report);
    const request = createRepairRequest(report, options.maxIterations);
    if (request.stopReason) return { value, reports, stopReason: request.stopReason };
    value = await options.repair(value, request);
  }
  return { value, reports, stopReason: "iteration-limit" as const };
};

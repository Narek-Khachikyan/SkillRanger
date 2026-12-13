import type { VerificationReport } from "../types.ts";
import { SkillRunError, type SkillRun } from "./types.ts";
import { assertValidVerificationReport, canonicalizeJson, missingUniversalContractFields, validateReportConsistency } from "./validation.ts";

export { deriveVerificationReportFile } from "./validation.ts";

export const validateVerificationReportForRun = (run: Pick<SkillRun, "domain" | "policy">, input: unknown): VerificationReport => {
  assertValidVerificationReport(input);
  validateReportConsistency(run, input);
  if (input.outcome === "verified" && (input.verificationStatus !== "passed" || input.gates.hardPassed !== true
    || input.findings.some((f) => f.gate === "hard") || input.evidence.length === 0)) {
    throw new SkillRunError("verification-blocked", "A verified outcome requires passed verification, passed hard gates, no hard findings, and evidence.");
  }
  const missingContracts = missingUniversalContractFields(run, input);
  if (missingContracts.length > 0) {
    throw new SkillRunError(
      "verification-blocked",
      `Always-on guidance skill output contracts are unsatisfied: ${missingContracts
        .map(({ skillId, fields }) => `${skillId} requires non-empty report fields in universalContracts: ${fields.join(", ")}`)
        .join(" ")}`,
      { requiredContractFields: missingContracts },
    );
  }
  return input;
};

export const canonicalizeVerificationReport = (report: VerificationReport): string => canonicalizeJson(report);

import { isDeepStrictEqual } from "node:util";
import { deriveVerificationEvidenceIds } from "./report-evidence.ts";
import type { SkillLedger, SkillRunV2, VerificationReportV2 } from "./types.ts";
import type { StrictValidatorDerivation } from "./verification.ts";

export type StrictCertificationProjection = Pick<VerificationReportV2, "iteration" | "gateResults" | "hardPassed" | "evidenceIds">;
export const strictGateOrder = (ledger: Pick<SkillLedger, "contract">, systemGateIds: readonly string[]) =>
  [...ledger.contract.gates.map(({ id }) => id), ...systemGateIds];

export const deriveStrictCertificationProjection = (
  run: Pick<SkillRunV2, "artifacts">, ledger: SkillLedger, derivation: StrictValidatorDerivation,
): StrictCertificationProjection => {
  const evidenceIds = deriveVerificationEvidenceIds(ledger, ledger.repairIterations);
  const artifactIds = new Set(evidenceIds);
  const artifacts = run.artifacts.filter(({ artifactId }) => artifactIds.has(artifactId));
  const gateResults = [
    ...ledger.contract.gates.map((gate) => {
      const ev = gate.evaluator;
      let passed = false, message: string | undefined;
      if (ev.type === "evidence-present") passed = artifacts.some(({ kind }) => kind === ev.evidenceKind);
      else if (ev.type === "schema-valid") passed = ev.schema === "input" || artifacts.some(({ validatedAs }) => validatedAs === ev.schema);
      else { const res = derivation.validatorResults[gate.id]; passed = res?.passed === true; message = res?.message ?? (res ? undefined : `Validator result missing: ${ev.validatorId}.`); }
      return { gateId: gate.id, passed, level: gate.level, ...(message === undefined ? {} : { message }) };
    }),
    ...derivation.systemGateResults,
  ];
  return { iteration: ledger.repairIterations, gateResults, hardPassed: gateResults.every((g) => g.level !== "hard" || g.passed), evidenceIds };
};

export const strictCertificationMatches = (report: VerificationReportV2 | undefined, expected: StrictCertificationProjection) =>
  report !== undefined && report.iteration === expected.iteration && report.hardPassed === expected.hardPassed
  && isDeepStrictEqual(report.evidenceIds, expected.evidenceIds) && isDeepStrictEqual(report.gateResults, expected.gateResults);

import { verificationReportEnums, verificationReportFieldSets, verificationReportSchemaVersion } from "./validation.ts";

const str = { type: "string" }, nonNegInt = { type: "integer", minimum: 0 };
const objSchema = (required: readonly string[], properties: Record<string, unknown>) =>
  ({ type: "object", additionalProperties: false, required: [...required], properties });

export const verificationReportInputSchema: Record<string, unknown> = objSchema(verificationReportFieldSets.root.required, {
  schemaVersion: { const: verificationReportSchemaVersion },
  domain: str, workflowId: str, iteration: nonNegInt,
  capabilityStatus: { enum: [...verificationReportEnums.capabilityStatus] },
  executionStatus: { enum: [...verificationReportEnums.executionStatus] },
  verificationStatus: { enum: [...verificationReportEnums.verificationStatus] },
  outcome: { enum: [...verificationReportEnums.outcome] },
  findings: {
    type: "array",
    items: objSchema(verificationReportFieldSets.finding.required, {
      id: str, code: str, source: str,
      severity: { enum: [...verificationReportEnums.severity] },
      gate: { enum: [...verificationReportEnums.gate] },
      message: str, evidence: { type: "array", items: str, description: "References backing the finding." },
      remediation: str, autofixable: { type: "boolean" }, affectedSurface: str,
    }),
  },
  gates: objSchema(verificationReportFieldSets.gates.required, { hardPassed: { type: "boolean" }, criticalFindings: nonNegInt, highFindings: nonNegInt }),
  evidence: {
    type: "array",
    items: objSchema(verificationReportFieldSets.artifact.required, {
      kind: str, description: str,
      path: { type: "string", description: "Project-contained relative path; required for a verified outcome." },
    }),
  },
  residualRisks: { type: "array", items: str },
  universalContracts: {
    type: "object",
    description: "Always-on guidance skill output contracts (ADR 0008): maps each selected core skill id to { reportField: non-empty statements }. The fields this run requires are declared by policy.artifacts.coreOutputContracts on inspect_skill_run; missing or empty required fields block verification with any outcome.",
    additionalProperties: { type: "object", additionalProperties: { type: "array", items: { type: "string", pattern: "\\S" } } },
  },
});

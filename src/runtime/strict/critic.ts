import type { CriticReportV2, ExecutionContractV2 } from "./types.ts";

const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmpty = (v: unknown) => typeof v === "string" && v.trim().length > 0;
export const criticReportV2RequiredFields = ["schemaVersion", "skillId", "criticInvocationId", "executorInvocationId", "outcome", "evidenceArtifactIds", "findings"] as const;
const contractHint = `Required CriticReportV2 fields: ${criticReportV2RequiredFields.join(", ")}; schemaVersion must be "2.0". This is not VisualCriticReport v1.`;

export const assertValidCriticReportV2: (input: unknown, contract: ExecutionContractV2) => asserts input is CriticReportV2 = (input, contract) => {
  if (!record(input)) throw new Error(`Critic report must be an object. ${contractHint}`);
  const req = [...criticReportV2RequiredFields] as string[];
  if (Object.keys(input).some((k) => !req.includes(k)) || req.some((k) => !Object.hasOwn(input, k))) throw new Error(`Critic report must use the closed v2 shape. ${contractHint}`);
  if (input.schemaVersion !== "2.0" || input.skillId !== contract.skillId) throw new Error("Critic report identity does not match the skill contract.");
  if (!nonEmpty(input.criticInvocationId) || !nonEmpty(input.executorInvocationId) || input.criticInvocationId === input.executorInvocationId) {
    throw new Error("Host-attested critic/executor invocation separation requires distinct invocation IDs; this does not technically prove independent execution.");
  }
  if (input.outcome !== "clean" && input.outcome !== "findings") throw new Error("Critic outcome is invalid.");
  if (!Array.isArray(input.evidenceArtifactIds) || input.evidenceArtifactIds.length === 0 || !input.evidenceArtifactIds.every(nonEmpty)) throw new Error("Critic report evidenceArtifactIds must be a non-empty array of artifact IDs.");
  if (!Array.isArray(input.findings) || (input.outcome === "clean" ? input.findings.length !== 0 : input.findings.length === 0)) throw new Error("Critic findings do not match the outcome.");
  const ruleIds = new Set(contract.rules.map(({ id }) => id)), fFields = ["id", "ruleId", "severity", "message", "evidenceArtifactIds", "remediation"];
  for (const [i, f] of input.findings.entries()) {
    if (!record(f)) throw new Error(`Critic finding ${i} must be an object.`);
    if (Object.keys(f).some((k) => !fFields.includes(k)) || fFields.some((k) => !Object.hasOwn(f, k))) throw new Error(`Critic finding ${i} must use the closed shape.`);
    if (!nonEmpty(f.id) || !nonEmpty(f.message) || !nonEmpty(f.remediation) || typeof f.ruleId !== "string" || !ruleIds.has(f.ruleId)) throw new Error(`Critic finding ${i} references an unknown rule or empty field.`);
    if (!["critical", "high", "medium", "low"].includes(f.severity as string) || !Array.isArray(f.evidenceArtifactIds) || f.evidenceArtifactIds.length === 0 || !f.evidenceArtifactIds.every(nonEmpty)) throw new Error(`Critic finding ${i} is invalid.`);
    for (const id of f.evidenceArtifactIds as string[]) {
      if (!(input.evidenceArtifactIds as string[]).includes(id)) throw new Error(`Critic finding ${i} references evidence artifact ${id} not included in top-level evidenceArtifactIds.`);
    }
  }
};

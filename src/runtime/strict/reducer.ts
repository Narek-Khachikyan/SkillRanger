import { createHash } from "node:crypto";
import path from "node:path";
import { assertValidExecutionContract } from "./contract.ts";
import { deriveStrictCertificationProjection } from "./certification.ts";
import { assertRuntimeStrictValidatorDerivation, type StrictValidatorDerivation } from "./verification.ts";
import { StrictSkillRunError, type EvidenceArtifact, type SkillContentChunk, type SkillLedger, type SkillRunV2, type StrictSkillSelection } from "./types.ts";

const shaPattern = /^sha256:[a-f0-9]{64}$/;
const fail: (code: ConstructorParameters<typeof StrictSkillRunError>[0], message: string) => never = (code, message) => { throw new StrictSkillRunError(code, message); };
const digest = (v: string) => `sha256:${createHash("sha256").update(v, "utf8").digest("hex")}`;
const now = () => new Date().toISOString();
const nextRev = (run: SkillRunV2, state = run.state): SkillRunV2 => ({ ...run, state, revision: run.revision + 1, updatedAt: now() });
const ledgerFor = (run: SkillRunV2, skillId: string) => run.skillLedgers.find((l) => l.skillId === skillId) ?? fail("run-integrity", `Unknown selected skill ${skillId}.`);
const terminal = (l: SkillLedger) => l.outcome !== undefined;
const allRead = (l: SkillLedger) => l.readReceipts.length === l.contentChunks.length;
const safeRelative = (v: string) => v.length > 0 && !path.isAbsolute(v) && !v.replace(/\\/g, "/").split("/").includes("..");

export const createContentChunks = (contentPath: string, content: string, maxBytes = 12 * 1024): SkillContentChunk[] => {
  if (!safeRelative(contentPath) || !Number.isInteger(maxBytes) || maxBytes < 1) fail("run-integrity", "Content chunk input is invalid.");
  const raw: string[] = [];
  let cur = "";
  const flush = () => { if (cur) raw.push(cur); cur = ""; };
  for (const line of content.match(/.*(?:\n|$)/gu)?.filter((l) => l.length > 0) ?? []) {
    if (Buffer.byteLength(line, "utf8") > maxBytes) {
      flush();
      for (const ch of line) {
        if (cur && Buffer.byteLength(cur + ch, "utf8") > maxBytes) flush();
        cur += ch;
      }
      flush();
    } else if (cur && Buffer.byteLength(cur + line, "utf8") > maxBytes) { flush(); cur = line; }
    else cur += line;
  }
  flush();
  if (raw.length === 0) raw.push("");
  return raw.map((chunk, ordinal) => ({ path: contentPath, ordinal, total: raw.length, sha256: digest(chunk), content: chunk }));
};

export const createStrictSkillRun = (input: {
  runId: string; domain: string; targetAgent: string; locale: SkillRunV2["locale"]; intent: SkillRunV2["intent"];
  selectedSkills: StrictSkillSelection[]; recommendations?: SkillRunV2["recommendations"];
  excludedRecommendations?: SkillRunV2["excludedRecommendations"]; now?: string; sourceControl?: SkillRunV2["sourceControl"];
}): SkillRunV2 => {
  if (!/^run_[a-z0-9_-]{7,127}$/.test(input.runId) || !shaPattern.test(input.intent.sha256) || input.selectedSkills.length === 0) fail("run-integrity", "Strict run input is invalid.");
  if (new Set(input.selectedSkills.map(({ skillId }) => skillId)).size !== input.selectedSkills.length) fail("run-integrity", "Selected skill ids must be unique.");
  const skillLedgers = input.selectedSkills.map((sel): SkillLedger => {
    assertValidExecutionContract(sel.contract);
    if (sel.contract.skillId !== sel.skillId || !shaPattern.test(sel.packageChecksum) || !shaPattern.test(sel.contractChecksum)) fail("run-integrity", `Invalid selected snapshot for ${sel.skillId}.`);
    for (const [i, ch] of sel.contentChunks.entries()) {
      if (ch.ordinal !== i || ch.total !== sel.contentChunks.length || digest(ch.content) !== ch.sha256) fail("run-integrity", `Invalid content snapshot for ${sel.skillId}.`);
    }
    const outcome = !sel.applicable ? "no-op" as const : sel.unmetPrerequisites.length > 0 ? "blocked" as const : undefined;
    return {
      skillId: sel.skillId, role: sel.role, mandatory: sel.mandatory, version: sel.version,
      packageChecksum: sel.packageChecksum, contractChecksum: sel.contractChecksum, contract: structuredClone(sel.contract),
      schemaSnapshots: structuredClone(sel.schemaSnapshots), schemaChecksums: structuredClone(sel.schemaChecksums),
      input: structuredClone(sel.input ?? {}), state: outcome ?? "reading",
      applicability: { applicable: sel.applicable, unmetPrerequisites: [...sel.unmetPrerequisites] },
      contentChunks: structuredClone(sel.contentChunks), readReceipts: [],
      steps: sel.contract.steps.map((s) => ({ ...structuredClone(s), status: s.type === "repair" ? "skipped" : "pending", attempts: [] })),
      repairIterations: 0, verificationReports: [], repairRequests: [], ...(outcome === undefined ? {} : { outcome }),
    };
  });
  const ts = input.now ?? now();
  return {
    schemaVersion: "2.0", certification: "strict", runId: input.runId, domain: input.domain,
    targetAgent: input.targetAgent, locale: input.locale, state: skillLedgers.some((l) => !terminal(l)) ? "reading" : "planned",
    revision: 0, createdAt: ts, updatedAt: ts, intent: structuredClone(input.intent),
    recommendations: structuredClone(input.recommendations ?? input.selectedSkills.map(({ skillId, role }) => ({ skillId, role, strictCompatible: true }))),
    excludedRecommendations: structuredClone(input.excludedRecommendations ?? []), skillLedgers, artifacts: [],
    sourceControl: structuredClone(input.sourceControl ?? { mode: "non-git" }),
  };
};

export const readNextStrictChunk = (source: SkillRunV2, skillId: string, deliveredAt = now()) => {
  const run = structuredClone(source), ledger = ledgerFor(run, skillId);
  if (terminal(ledger)) fail("skill-content-unread", `Skill ${skillId} is already terminal.`);
  const chunk = ledger.contentChunks[ledger.readReceipts.length];
  if (!chunk) fail("skill-content-unread", `Every content chunk for ${skillId} is already recorded.`);
  ledger.readReceipts.push({ path: chunk.path, ordinal: chunk.ordinal, total: chunk.total, sha256: chunk.sha256, deliveredAt });
  if (allRead(ledger)) ledger.state = "ready";
  return { run: nextRev(run, run.skillLedgers.some((c) => !terminal(c) && !allRead(c)) ? "reading" : "ready"), chunk: structuredClone(chunk) };
};

export const beginStrictStep = (source: SkillRunV2, skillId: string, stepId: string): SkillRunV2 => {
  const run = structuredClone(source), ledger = ledgerFor(run, skillId);
  if (!allRead(ledger)) fail("skill-content-unread", `Every mandatory content chunk for ${skillId} must be read.`);
  if (run.skillLedgers.some((c) => c.steps.some((s) => s.status === "active"))) fail("step-out-of-order", "Only one strict step may be active.");
  const next = ledger.steps.find((s) => s.status === "pending");
  if (!next || next.id !== stepId) fail("step-out-of-order", `Next strict step is ${next?.id ?? "none"}, not ${stepId}.`);
  next.status = "active";
  next.attempts.push({ attempt: next.attempts.length + 1, startedAt: now(), evidenceIds: [] });
  ledger.state = "running";
  return nextRev(run, "running");
};

export const addStrictEvidence = (source: SkillRunV2, artifact: EvidenceArtifact): SkillRunV2 => {
  const run = structuredClone(source);
  if (run.artifacts.some(({ artifactId }) => artifactId === artifact.artifactId) || !shaPattern.test(artifact.sha256)
    || !safeRelative(artifact.path) || !Number.isInteger(artifact.size) || artifact.size < 0
    || (artifact.sourceControl.mode !== "git" && artifact.sourceControl.mode !== "non-git")) {
    fail("artifact-integrity", `Invalid or duplicate evidence artifact ${artifact.artifactId}.`);
  }
  const produced = artifact.attributions.filter(({ relation }) => relation === "produced");
  if (produced.length !== 1) fail("artifact-integrity", "Evidence requires exactly one produced attribution.");
  for (const attr of artifact.attributions) {
    const ledger = ledgerFor(run, attr.skillId);
    const step = ledger.steps.find(({ id }) => id === attr.stepId) ?? fail("step-out-of-order", `Unknown attribution step ${attr.stepId}.`);
    const attempt = step.attempts.at(-1);
    if (step.status !== "active" || !attempt || attempt.attempt !== attr.attempt) fail("step-out-of-order", `Evidence is not attributed to the active attempt for ${step.id}.`);
    const knownRules = new Set(ledger.contract.rules.map(({ id }) => id));
    const unknown = attr.ruleIds.find((id) => !knownRules.has(id));
    if (unknown) fail("unknown-rule-id", `Unknown canonical rule id ${unknown}.`);
  }
  run.artifacts.push(structuredClone(artifact));
  ledgerFor(run, produced[0].skillId).steps.find(({ id }) => id === produced[0].stepId)!.attempts.at(-1)!.evidenceIds.push(artifact.artifactId);
  return nextRev(run);
};

export const completeStrictStep = (source: SkillRunV2, skillId: string, stepId: string): SkillRunV2 => {
  const run = structuredClone(source), ledger = ledgerFor(run, skillId);
  const step = ledger.steps.find(({ id }) => id === stepId) ?? fail("step-out-of-order", `Unknown step ${stepId}.`);
  const attempt = step.attempts.at(-1);
  if (step.status !== "active" || !attempt) fail("step-out-of-order", `Step ${stepId} is not active.`);
  const artifacts = run.artifacts.filter(({ artifactId }) => attempt.evidenceIds.includes(artifactId));
  const missing = step.requiredEvidenceKinds.filter((k) => !artifacts.some((a) => a.kind === k));
  if (missing.length > 0) fail("evidence-missing", `Step ${stepId} is missing evidence: ${missing.join(", ")}.`);
  attempt.completedAt = now();
  step.status = "satisfied";
  ledger.state = "ready";
  return nextRev(run, ledger.steps.some((c) => c.status === "pending") ? "ready" : "verifying");
};

export const verifyStrictSkill = (source: SkillRunV2, skillId: string, input: StrictValidatorDerivation): SkillRunV2 => {
  assertRuntimeStrictValidatorDerivation(input);
  if (!input.artifactIntegrity.passed) fail("artifact-integrity", input.artifactIntegrity.message ?? "Strict evidence integrity failed.");
  const run = structuredClone(source), ledger = ledgerFor(run, skillId);
  if (ledger.steps.some((s) => s.status === "active" || s.status === "pending")) fail("step-out-of-order", `Skill ${skillId} has incomplete workflow steps.`);
  const projection = deriveStrictCertificationProjection(run, ledger, input);
  const report = { schemaVersion: "2.0" as const, skillId, generatedAt: now(), ...projection };
  ledger.verificationReports.push(report);
  if (report.hardPassed) { ledger.state = "used"; ledger.outcome = "used"; return nextRev(run, "verifying"); }
  const failedGates = projection.gateResults.filter((g) => g.level === "hard" && !g.passed).map(({ gateId }) => gateId);
  if (ledger.repairIterations >= ledger.contract.maxRepairIterations) { ledger.state = "blocked"; ledger.outcome = "blocked"; return nextRev(run, "blocked"); }
  const repairIndex = ledger.steps.findIndex((s) => s.type === "repair");
  if (repairIndex < 0) fail("hard-gate-failed", `Hard gates failed without a repair step: ${failedGates.join(", ")}.`);
  ledger.repairIterations += 1;
  ledger.repairRequests.push({
    schemaVersion: "2.0", skillId, iteration: ledger.repairIterations, maxIterations: ledger.contract.maxRepairIterations,
    gateIds: failedGates, sourceReportIndex: ledger.verificationReports.length - 1,
  });
  ledger.steps.forEach((s, i) => { if (i >= repairIndex) s.status = "pending"; });
  ledger.state = "repair-required";
  return nextRev(run, "repair-required");
};

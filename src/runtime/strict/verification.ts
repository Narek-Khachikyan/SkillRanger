import { assertValidCriticReportV2 } from "./critic.ts";
import { atOrAfter, canonicalCriticArtifact, parse, type Result, type ValidatorEvaluationContext } from "./core-validators.ts";
import { deriveVerificationEvidenceIds } from "./report-evidence.ts";
import { criticSystemGateId } from "./system-gates.ts";
import { resolveTrustedValidatorRegistry, type TrustedValidatorRegistry } from "./validator-registry.ts";
import { StrictSkillRunError, type CriticReportV2, type EvidenceArtifact, type SkillLedger, type SkillRunV2, type StrictSystemGateResult, type VerifiedRunDirection } from "./types.ts";

export { criticSystemGateId };
export type StrictValidatorDerivation = { artifactIntegrity: Result; validatorResults: Record<string, Result>; systemGateResults: StrictSystemGateResult[] };
export type StrictValidatorObservation = {
  gateId: string; validatorId: string; skillId: string; artifacts: readonly EvidenceArtifact[];
  evidence: { output?: unknown; verificationInput?: unknown; sourceReview?: unknown; criticReport?: unknown };
  result: Readonly<Result>;
};
export type StrictValidatorObserver = (observation: StrictValidatorObservation) => void | Promise<void>;

export const resolveCertifiedDirectionArtifact = (
  ledgers: readonly Pick<SkillLedger, "skillId" | "contract" | "steps">[],
  artifacts: readonly EvidenceArtifact[],
): EvidenceArtifact | undefined => {
  const dirSteps = new Set(ledgers.flatMap((l) => l.contract.steps.filter((s) => s.requiredEvidenceKinds.includes("design-direction")).map(({ id }) => id)));
  const latestArt = () => [...artifacts].reverse().find(({ kind }) => kind === "design-direction");
  if (dirSteps.size === 0) return latestArt();
  let latestStepId: string | undefined, latestAttempt = -1;
  for (const l of ledgers) {
    for (const stepId of dirSteps) {
      const attempt = l.steps.find(({ id }) => id === stepId)?.attempts.at(-1)?.attempt;
      if (attempt !== undefined && attempt > latestAttempt) { latestAttempt = attempt; latestStepId = stepId; }
    }
  }
  return [...artifacts].reverse().find((a) => a.kind === "design-direction" && a.attributions.some((at) =>
    at.relation === "produced" && at.stepId === latestStepId && at.attempt === latestAttempt)) ?? latestArt();
};

const authenticDerivations = new WeakSet<object>();
const registerDerivation = (d: StrictValidatorDerivation) => { authenticDerivations.add(d); return d; };
export const assertRuntimeStrictValidatorDerivation: (input: unknown) => asserts input is StrictValidatorDerivation = (input) => {
  if (typeof input !== "object" || input === null || !authenticDerivations.has(input)) {
    throw new StrictSkillRunError("run-integrity", "Strict verification requires a runtime-derived validator result.");
  }
};

const getExpectedScreenshotsForCritic = (ledger: SkillLedger, artifacts: EvidenceArtifact[], criticArt: EvidenceArtifact): EvidenceArtifact[] => {
  const attr = criticArt.attributions.find(({ relation }) => relation === "produced");
  if (!attr) return [];
  const stepIdx = ledger.contract.steps.findIndex(({ id }) => id === attr.stepId);
  const artIdx = artifacts.findIndex(({ artifactId }) => artifactId === criticArt.artifactId);
  if (stepIdx === -1 || artIdx === -1) return [];
  const prevSteps = new Set(ledger.contract.steps.slice(0, stepIdx).map(({ id }) => id));
  const shots = artifacts.slice(0, artIdx).filter((a) => a.kind.includes("screenshot") && a.attributions.some(({ relation, stepId }) => relation === "produced" && prevSteps.has(stepId)));
  const latest = shots.at(-1)?.attributions.find(({ relation }) => relation === "produced");
  return latest ? shots.filter((a) => a.attributions.some(({ relation, stepId, attempt }) => relation === "produced" && stepId === latest.stepId && attempt === latest.attempt)) : [];
};

const failCritic = (message: string): StrictSystemGateResult => ({ gateId: criticSystemGateId, passed: false, level: "hard", message });
const attemptStartedAt = (ledger: SkillLedger, a: EvidenceArtifact) => {
  const p = a.attributions.find(({ relation }) => relation === "produced");
  return ledger.steps.find(({ id }) => id === p?.stepId)?.attempts.find((at) => at.attempt === p?.attempt)?.startedAt;
};

const deriveCriticSystemGate = (ledger: SkillLedger, artifacts: EvidenceArtifact[], bytes: Map<string, Buffer>): StrictSystemGateResult | undefined => {
  const critics = artifacts.filter(({ validatedAs }) => validatedAs === "critic-report");
  if (critics.length === 0) return undefined;
  const artifactIds = new Set(artifacts.map(({ artifactId }) => artifactId));
  for (const a of critics) {
    const report = parse<CriticReportV2>(a, bytes);
    if (!report) continue;
    assertValidCriticReportV2(report, ledger.contract);
    if (!report.evidenceArtifactIds.every((id) => artifactIds.has(id))) return failCritic("Critic report references evidence artifact IDs that do not exist.");
    const expected = getExpectedScreenshotsForCritic(ledger, artifacts, a);
    if (expected.length > 0) {
      if (!expected.every(({ artifactId }) => report.evidenceArtifactIds.includes(artifactId))) return failCritic("Critic report does not cover all required screenshot artifacts.");
      const expectedIds = new Set(expected.map(({ artifactId }) => artifactId));
      const missing = report.findings.find((f) => !f.evidenceArtifactIds.some((id) => expectedIds.has(id)));
      if (missing) return failCritic(`Critic finding ${missing.id} does not reference a required screenshot artifact.`);
    }
  }
  const latestRepair = ledger.steps.filter(({ type }) => type === "repair").flatMap(({ attempts }) => attempts).filter((a) => a.completedAt !== undefined).at(-1);
  const current = latestRepair ? critics.filter((a) => { const s = attemptStartedAt(ledger, a); return Boolean(s && atOrAfter(s, latestRepair.startedAt)); }) : critics;
  if (latestRepair && ledger.repairRequests.some((r) => r.gateIds.includes(criticSystemGateId))) {
    const freshClean = current.some((a) => {
      const r = parse<CriticReportV2>(a, bytes);
      if (r?.outcome !== "clean") return false;
      const exp = getExpectedScreenshotsForCritic(ledger, artifacts, a);
      return exp.length === 0 || exp.every(({ artifactId }) => r.evidenceArtifactIds.includes(artifactId));
    });
    if (!freshClean) return failCritic("Repair was performed, but no fresh clean critic report covering the fresh screenshots was submitted.");
  }
  const unresolved = current.find((a) => parse<CriticReportV2>(a, bytes)?.outcome === "findings");
  if (unresolved) return failCritic(`Critic reported ${parse<CriticReportV2>(unresolved, bytes)?.findings.length ?? 1} unresolved finding(s).`);
  return { gateId: criticSystemGateId, passed: true, level: "hard" };
};

export const deriveStrictValidatorResults = async (
  projectRoot: string, run: SkillRunV2, ledger: SkillLedger, observer?: StrictValidatorObserver,
  registry: TrustedValidatorRegistry = resolveTrustedValidatorRegistry(run), options: { verifiedRuns?: readonly VerifiedRunDirection[] } = {},
): Promise<StrictValidatorDerivation> => {
  const results: Record<string, Result> = {};
  const ids = new Set(deriveVerificationEvidenceIds(ledger, ledger.repairIterations));
  const artifacts = run.artifacts.filter(({ artifactId }) => ids.has(artifactId));
  const artifactBytes = new Map<string, Buffer>();
  const integrityEval = registry.resolveValidator("core/artifact-integrity");
  if (!integrityEval) throw new StrictSkillRunError("run-integrity", "The trusted validator registry cannot resolve core/artifact-integrity.");
  const artifactIntegrity = await integrityEval({ projectRoot, ledger, artifacts, artifactBytes });
  if (!artifactIntegrity.passed) return registerDerivation({ artifactIntegrity, validatorResults: results, systemGateResults: [] });

  const output = parse(artifacts.findLast(({ validatedAs }) => validatedAs === "output"), artifactBytes);
  const verificationInput = parse(artifacts.findLast(({ kind }) => kind === "verification-input"), artifactBytes);
  const direction = parse(resolveCertifiedDirectionArtifact([ledger], artifacts), artifactBytes);
  const execPolicy = parse(artifacts.findLast(({ kind }) => kind === "execution-policy"), artifactBytes);
  const divCount = typeof execPolicy === "object" && execPolicy !== null && !Array.isArray(execPolicy) ? (execPolicy as Record<string, unknown>).diversificationCount : undefined;
  const diversificationCount = Number.isInteger(divCount) && (divCount as number) >= 1 ? (divCount as number) : undefined;
  const srcProd = artifacts.findLast(({ kind }) => kind === "implementation-diff")?.attributions.find(({ relation }) => relation === "produced");
  const sourceReview = srcProd ? artifacts.filter((a) => a.kind === "implementation-diff" && a.attributions.some((at) =>
    at.relation === "produced" && at.skillId === srcProd.skillId && at.stepId === srcProd.stepId && at.attempt === srcProd.attempt))
    .map((a) => artifactBytes.get(a.artifactId)?.toString("utf8") ?? "") : [];
  const criticReport = parse<CriticReportV2>(canonicalCriticArtifact(ledger, artifacts), artifactBytes);
  const criticSystemGate = deriveCriticSystemGate(ledger, artifacts, artifactBytes);

  for (const gate of ledger.contract.gates) {
    if (gate.evaluator.type !== "validator") continue;
    const { validatorId } = gate.evaluator;
    const evaluator = registry.resolveValidator(validatorId);
    const result: Result = evaluator
      ? await evaluator({
        projectRoot, ledger, artifacts, artifactBytes, output, verificationInput, sourceReview, criticReport, gateId: gate.id,
        ...(direction === undefined ? {} : { direction }),
        ...(options.verifiedRuns === undefined ? {} : { verifiedRuns: options.verifiedRuns }),
        ...(diversificationCount === undefined ? {} : { diversificationCount }),
      } as ValidatorEvaluationContext)
      : { passed: false, message: `Validator result missing: ${validatorId}.` };
    results[gate.id] = result;
    if (observer) {
      try { await observer(structuredClone({ gateId: gate.id, validatorId, skillId: ledger.skillId, artifacts, evidence: { output, verificationInput, sourceReview, criticReport }, result })); }
      catch { /* Instrumentation cannot alter certification. */ }
    }
  }
  return registerDerivation({ artifactIntegrity, validatorResults: results, systemGateResults: criticSystemGate ? [criticSystemGate] : [] });
};

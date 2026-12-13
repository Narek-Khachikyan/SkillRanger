import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { assertValidExecutionContract } from "./contract.ts";
import { isRfc3339DateTime } from "./date-time.ts";
import { deriveVerificationEvidenceIds } from "./report-evidence.ts";
import { criticSystemGateId } from "./system-gates.ts";
import { strictGateOrder } from "./certification.ts";
import { StrictSkillRunError, type ExecutionContractV2, type SkillLedger, type SkillRunV2 } from "./types.ts";

type Rec = Record<string, unknown>;
const record = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const checksum = /^sha256:[a-f0-9]{64}$/;
const states = new Set(["planned", "reading", "ready", "running", "verifying", "repair-required", "verified", "blocked", "failed"]);
const ledgerStates = new Set(["reading", "ready", "running", "verifying", "repair-required", "used", "no-op", "blocked"]);
const stepStatuses = new Set(["pending", "active", "satisfied", "skipped", "blocked"]);
const safeRelative = (v: unknown) => typeof v === "string" && v.length > 0 && !path.isAbsolute(v) && !v.replace(/\\/g, "/").split("/").includes("..");
const digest = (v: string) => `sha256:${createHash("sha256").update(v, "utf8").digest("hex")}`;
const fail: (message: string) => never = (message) => { throw new StrictSkillRunError("run-integrity", message); };
const check = (cond: boolean, message: string) => { if (!cond) fail(message); };
const exactKeys = (v: Rec, req: string[], opt: string[], label: string) => {
  const allowed = new Set([...req, ...opt]);
  const unknown = Object.keys(v).find((k) => !allowed.has(k));
  if (unknown) fail(`${label} contains unknown property ${unknown}.`);
  const missing = req.find((k) => !Object.hasOwn(v, k));
  if (missing) fail(`${label} is missing ${missing}.`);
};
const failedHardGateIds = (report: Rec) => (report.gateResults as unknown[]).filter(record).filter((g) => g.level === "hard" && g.passed === false).map((g) => g.gateId);

const assertAttempts = (skillId: string, step: Rec, artifactIds: Set<string>) => {
  const attempts = step.attempts as unknown[], sid = `${skillId}/${String(step.id)}`;
  attempts.forEach((raw, idx) => {
    if (!record(raw) || raw.attempt !== idx + 1 || !isRfc3339DateTime(raw.startedAt) || !Array.isArray(raw.evidenceIds) || !raw.evidenceIds.every((id) => typeof id === "string" && artifactIds.has(id))) {
      fail(`Invalid attempt ${idx + 1} for ${sid}.`);
    }
    exactKeys(raw, ["attempt", "startedAt", "evidenceIds"], ["completedAt"], `attempt ${idx + 1} for ${sid}`);
    check(new Set(raw.evidenceIds).size === raw.evidenceIds.length, `Attempt ${idx + 1} for ${sid} has duplicate evidence ids.`);
    check(raw.completedAt === undefined || isRfc3339DateTime(raw.completedAt), `Invalid completion timestamp for ${sid}.`);
    check(typeof raw.completedAt !== "string" || Date.parse(raw.completedAt) >= Date.parse(raw.startedAt), `Completion timestamp precedes start for ${sid}.`);
  });
  const latest = attempts.at(-1);
  check(step.status !== "active" || (record(latest) && latest.completedAt === undefined), `Active step ${String(step.id)} must have an incomplete latest attempt.`);
  check(step.status !== "satisfied" || (record(latest) && typeof latest.completedAt === "string"), `Satisfied step ${String(step.id)} must have a completed latest attempt.`);
};

const assertVerificationReports = (skillId: string, ledger: Rec, artifactsById: Map<string, Rec>) => {
  const contractGateById = new Map((ledger.contract as ExecutionContractV2).gates.map((g) => [g.id, g]));
  (ledger.verificationReports as unknown[]).forEach((raw, idx) => {
    if (!record(raw)) fail(`Invalid verification report ${idx} for ${skillId}.`);
    exactKeys(raw, ["schemaVersion", "skillId", "iteration", "generatedAt", "gateResults", "hardPassed", "evidenceIds"], [], `verification report ${idx} for ${skillId}`);
    if (raw.schemaVersion !== "2.0" || raw.skillId !== skillId || raw.iteration !== idx || !isRfc3339DateTime(raw.generatedAt)
      || !Array.isArray(raw.gateResults) || !Array.isArray(raw.evidenceIds) || !raw.evidenceIds.every((id) => typeof id === "string" && artifactsById.has(id))) fail(`Invalid verification report ${idx} for ${skillId}.`);
    const expectedIds = deriveVerificationEvidenceIds(ledger as unknown as Pick<SkillLedger, "steps">, idx);
    check(new Set(raw.evidenceIds).size === raw.evidenceIds.length && isDeepStrictEqual(raw.evidenceIds, expectedIds), `Verification report ${idx} for ${skillId} has a forged evidence snapshot.`);
    const expectedGates = strictGateOrder(ledger as unknown as Pick<SkillLedger, "contract">, expectedIds.some((id) => artifactsById.get(id)?.validatedAs === "critic-report") ? [criticSystemGateId] : []);
    check(isDeepStrictEqual(raw.gateResults.map((g) => (record(g) ? g.gateId : undefined)), expectedGates), `Verification report ${idx} for ${skillId} has an inconsistent gate order or cardinality.`);
    raw.gateResults.forEach((rg, gi) => {
      if (!record(rg)) fail(`Invalid gate result ${gi} in report ${idx} for ${skillId}.`);
      exactKeys(rg, ["gateId", "passed", "level"], ["message"], `gate result ${gi} in report ${idx} for ${skillId}`);
      const exp = typeof rg.gateId === "string" ? contractGateById.get(rg.gateId) : undefined, sys = rg.gateId === criticSystemGateId;
      check((Boolean(exp) || sys) && (!exp || rg.level === exp.level) && (!sys || rg.level === "hard") && typeof rg.passed === "boolean" && (rg.message === undefined || typeof rg.message === "string"),
        `Gate result ${gi} in report ${idx} is not an allowed gate for ${skillId}.`);
    });
    check(raw.hardPassed === raw.gateResults.every((g) => record(g) && (g.level !== "hard" || g.passed === true)), `Derived hard-gate result mismatch in report ${idx} for ${skillId}.`);
  });
};

const assertLedgerLifecycle = (skillId: string, ledger: Rec) => {
  const contract = ledger.contract as ExecutionContractV2, repIters = ledger.repairIterations as number;
  const reports = ledger.verificationReports as Rec[], requests = ledger.repairRequests as unknown[];
  const steps = ledger.steps as Rec[], repairSteps = steps.filter((s) => s.type === "repair"), app = ledger.applicability as Rec;
  check(Number.isInteger(repIters) && repIters >= 0 && repIters <= contract.maxRepairIterations && reports.length >= repIters && reports.length <= repIters + 1 && requests.length === repIters, `Invalid repair iteration bookkeeping for ${skillId}.`);
  requests.forEach((raw, idx) => {
    if (!record(raw)) fail(`Invalid repair request ${idx} for ${skillId}.`);
    exactKeys(raw, ["schemaVersion", "skillId", "iteration", "maxIterations", "gateIds", "sourceReportIndex"], [], `repair request ${idx} for ${skillId}`);
    const src = reports[idx];
    check(raw.schemaVersion === "2.0" && raw.skillId === skillId && raw.iteration === idx + 1 && raw.maxIterations === contract.maxRepairIterations && raw.sourceReportIndex === idx && record(src) && src.hardPassed === false && Array.isArray(raw.gateIds) && isDeepStrictEqual(raw.gateIds, failedHardGateIds(src)), `Repair request ${idx} is inconsistent for ${skillId}.`);
  });
  check(repIters !== 0 || repairSteps.every((s) => s.status === "skipped"), `Repair steps for ${skillId} cannot start before a failed verification.`);
  check(repIters <= 0 || repairSteps.every((s) => s.status !== "skipped"), `Repair steps for ${skillId} must be enabled after a failed verification.`);
  check(ledger.state !== "repair-required" || repairSteps.some((s) => s.status === "pending"), `Repair-required ledger ${skillId} lacks a pending repair step.`);
  const terminal = ledger.state === "used" || ledger.state === "no-op" || ledger.state === "blocked";
  check((ledger.outcome !== undefined) === terminal && (!terminal || ledger.outcome === ledger.state), `Terminal state mismatch for ${skillId}.`);
  check(ledger.outcome !== "no-op" || app.applicable === false, `No-op ledger ${skillId} must be inapplicable.`);
  if (ledger.outcome === "blocked") {
    if (reports.length === 0) check(app.applicable === true && (app.unmetPrerequisites as unknown[]).length > 0, `Prerequisite-blocked ledger ${skillId} lacks unmet prerequisites.`);
    else {
      const latest = reports.at(-1);
      check(app.applicable === true && (app.unmetPrerequisites as unknown[]).length === 0 && record(latest) && latest.hardPassed === false && failedHardGateIds(latest).length > 0 && repIters === contract.maxRepairIterations && reports.length === contract.maxRepairIterations + 1 && steps.every((s) => s.status === "satisfied"), `Report-blocked ledger ${skillId} is inconsistent with exhausted hard-gate repair.`);
    }
  }
  if (ledger.state === "used" || ledger.outcome === "used") {
    check(!steps.some((s) => s.status === "active" || s.status === "pending"), `Used ledger ${skillId} has unfinished workflow steps.`);
    check(!steps.some((s) => s.type !== "repair" && s.status !== "satisfied"), `Used ledger ${skillId} has incomplete workflow steps.`);
    const latest = reports.at(-1);
    check(record(latest) && latest.hardPassed === true, `Used ledger ${skillId} lacks a passing verification report.`);
  }
  const activeCount = steps.filter((s) => s.status === "active").length;
  const allRead = (ledger.readReceipts as unknown[]).length === (ledger.contentChunks as unknown[]).length;
  check(ledger.state !== "reading" || (!allRead && ledger.outcome === undefined), `Reading ledger ${skillId} has no unread skill content.`);
  check(ledger.state !== "ready" || (allRead && activeCount === 0 && !repairSteps.some((s) => s.status === "pending") && ledger.outcome === undefined), `Ready ledger ${skillId} is incompatible with its workflow state.`);
  check(ledger.state !== "running" || (activeCount === 1 && ledger.outcome === undefined), `Running ledger ${skillId} must own exactly one active step.`);
  check(ledger.state === "running" || activeCount === 0, `Active step for ${skillId} requires a running ledger.`);
  check(ledger.state !== "verifying" || (allRead && ledger.outcome === undefined && !steps.some((s) => s.status === "active" || s.status === "pending")), `Verifying ledger ${skillId} has incomplete workflow steps.`);
};

const assertArtifactsGraph = (artifacts: Rec[], ledgers: Map<string, Rec>) => {
  const byId = new Map(artifacts.map((a) => [a.artifactId as string, a]));
  artifacts.forEach((artifact, idx) => {
    let produced = 0, producer: Rec | undefined;
    (artifact.attributions as unknown[]).forEach((raw) => {
      if (!record(raw)) fail(`Invalid artifact attribution at index ${idx}.`);
      exactKeys(raw, ["skillId", "stepId", "attempt", "relation", "ruleIds"], [], `artifact attribution at index ${idx}`);
      const ledger = typeof raw.skillId === "string" ? ledgers.get(raw.skillId) : undefined;
      const step = ledger && (ledger.steps as Rec[]).find((c) => c.id === raw.stepId);
      const attempt = step && (step.attempts as Rec[]).find((c) => c.attempt === raw.attempt);
      const ruleIds = ledger ? new Set((ledger.contract as ExecutionContractV2).rules.map(({ id }) => id)) : new Set<string>();
      check(Boolean(ledger && step && attempt && ["produced", "informed", "verified"].includes(raw.relation as string) && Array.isArray(raw.ruleIds) && raw.ruleIds.every((id) => typeof id === "string" && ruleIds.has(id))), `Artifact attribution at index ${idx} is outside the persisted execution graph.`);
      if (raw.relation === "produced") { produced += 1; producer = raw; }
    });
    if (produced !== 1 || !producer) fail(`Artifact at index ${idx} must have exactly one producer.`);
    const step = (ledgers.get(producer.skillId as string)!.steps as Rec[]).find(({ id }) => id === producer!.stepId)!;
    const attempt = (step.attempts as Rec[]).find(({ attempt: a }) => a === producer!.attempt)!;
    check((attempt.evidenceIds as unknown[]).includes(artifact.artifactId), `Artifact ${String(artifact.artifactId)} is absent from its producing attempt.`);
  });
  for (const [skillId, ledger] of ledgers) for (const step of ledger.steps as Rec[]) for (const attempt of step.attempts as Rec[]) {
    for (const artifactId of attempt.evidenceIds as string[]) {
      const prods = (byId.get(artifactId)?.attributions as unknown[] | undefined)?.filter((a) => record(a) && a.relation === "produced") ?? [];
      check(prods.length === 1 && record(prods[0]) && prods[0].skillId === skillId && prods[0].stepId === step.id && prods[0].attempt === attempt.attempt, `Evidence ${artifactId} is not owned by ${skillId}/${String(step.id)}/${String(attempt.attempt)}.`);
    }
  }
};

const assertAggregateRunState = (run: Rec, ledgers: Rec[], activeCount: number) => {
  const s = run.state, termCount = ledgers.filter((l) => l.outcome !== undefined).length;
  check(s !== "running" || activeCount === 1, "Aggregate running state has no active step.");
  check(s !== "failed" || activeCount === 0, "Aggregate failed state cannot retain an active step.");
  check(s !== "planned" || (termCount === ledgers.length && !ledgers.some((l) => l.outcome === "used")), "Aggregate planned state is incompatible with its ledger outcomes.");
  check(s !== "reading" || ledgers.some((l) => l.state === "reading" && l.outcome === undefined && (l.readReceipts as unknown[]).length < (l.contentChunks as unknown[]).length), "Aggregate reading state has no unread skill content.");
  check(s !== "ready" || ledgers.some((l) => {
    const steps = l.steps as Rec[];
    return l.state === "ready" && l.outcome === undefined && (l.readReceipts as unknown[]).length === (l.contentChunks as unknown[]).length
      && (steps.some((st) => st.type !== "repair" && st.status === "pending") || (steps.every((st) => st.type === "repair" && st.status === "skipped") && l.repairIterations === 0 && (l.verificationReports as unknown[]).length === 0));
  }), "Aggregate ready state has no ready ledger.");
  check(s !== "verifying" || (activeCount === 0
    ? ledgers.some((l) => l.state === "used" || ((l.state === "ready" || l.state === "verifying") && l.outcome === undefined && (l.steps as Rec[]).some((st) => st.type !== "repair") && (l.steps as Rec[]).every((st) => st.type === "repair" || st.status === "satisfied")))
    : ledgers.some((l) => l.state === "used" && l.outcome === "used")), "Aggregate verifying state has no compatible verification result.");
  check(s !== "repair-required" || ledgers.some((l) => l.state === "repair-required"), "Aggregate repair-required state has no repair-required ledger.");
  check(s !== "verified" || (termCount === ledgers.length && !ledgers.some((l) => l.outcome === "blocked")), "Aggregate verified state is incompatible with its ledger outcomes.");
  check(s !== "blocked" || ledgers.some((l) => l.outcome === "blocked"), "Aggregate blocked state has no blocked ledger.");
};

export const assertValidStrictSkillRun: (input: unknown) => asserts input is SkillRunV2 = (input) => {
  if (!record(input)) fail("Strict run must be an object.");
  exactKeys(input, ["schemaVersion", "certification", "runId", "domain", "targetAgent", "locale", "state", "revision", "createdAt", "updatedAt", "intent", "recommendations", "excludedRecommendations", "skillLedgers", "artifacts", "sourceControl"], [], "strict run");
  check(input.schemaVersion === "2.0" && input.certification === "strict" && typeof input.runId === "string" && /^run_[a-z0-9_-]{7,127}$/.test(input.runId), "Strict run identity is invalid.");
  check(states.has(input.state as string) && Number.isInteger(input.revision) && (input.revision as number) >= 0, "Strict run state or revision is invalid.");
  if (!isRfc3339DateTime(input.createdAt) || !isRfc3339DateTime(input.updatedAt)) fail("Strict run timestamps are invalid.");
  check(Date.parse(input.updatedAt) >= Date.parse(input.createdAt), "Strict run update timestamp precedes creation.");
  check(record(input.intent) && checksum.test(input.intent.sha256 as string) && typeof input.intent.normalizedGoal === "string", "Strict run intent is invalid.");
  if (!Array.isArray(input.recommendations) || !Array.isArray(input.excludedRecommendations) || !Array.isArray(input.skillLedgers) || input.skillLedgers.length === 0 || !Array.isArray(input.artifacts)) fail("Strict run recommendations, ledgers, or artifacts are invalid.");
  check(record(input.sourceControl) && (input.sourceControl.mode === "git" || input.sourceControl.mode === "non-git"), "Strict run source-control snapshot is invalid.");

  const ledgers: Rec[] = [], ledgerBySkillId = new Map<string, Rec>();
  for (const [idx, raw] of input.skillLedgers.entries()) {
    if (!record(raw)) fail(`skillLedgers[${idx}] must be an object.`);
    exactKeys(raw, ["skillId", "role", "mandatory", "version", "packageChecksum", "contractChecksum", "contract", "schemaSnapshots", "schemaChecksums", "input", "state", "applicability", "contentChunks", "readReceipts", "steps", "repairIterations", "verificationReports", "repairRequests"], ["outcome"], `skillLedgers[${idx}]`);
    const skillId = raw.skillId;
    if (typeof skillId !== "string" || ledgerBySkillId.has(skillId)) fail("Strict run skill ids must be unique strings.");
    ledgers.push(raw); ledgerBySkillId.set(skillId, raw);
    check(checksum.test(raw.packageChecksum as string) && checksum.test(raw.contractChecksum as string) && ledgerStates.has(raw.state as string), `Invalid snapshot for ${skillId}.`);
    assertValidExecutionContract(raw.contract);
    if (raw.contract.skillId !== skillId || digest(JSON.stringify(raw.contract)) !== raw.contractChecksum || !record(raw.schemaSnapshots) || !record(raw.schemaSnapshots.input) || !record(raw.schemaSnapshots.output)
      || !record(raw.schemaChecksums) || digest(JSON.stringify(raw.schemaSnapshots.input)) !== raw.schemaChecksums.input || digest(JSON.stringify(raw.schemaSnapshots.output)) !== raw.schemaChecksums.output
      || !record(raw.input) || !record(raw.applicability) || typeof raw.applicability.applicable !== "boolean" || !Array.isArray(raw.applicability.unmetPrerequisites) || !raw.applicability.unmetPrerequisites.every((i: unknown) => typeof i === "string")
      || !Array.isArray(raw.contentChunks) || !Array.isArray(raw.readReceipts) || !Array.isArray(raw.steps) || !Array.isArray(raw.verificationReports) || !Array.isArray(raw.repairRequests)) fail(`Invalid ledger structure for ${skillId}.`);
    exactKeys(raw.applicability, ["applicable", "unmetPrerequisites"], [], `applicability for ${skillId}`);
    const chunks = raw.contentChunks as unknown[], receipts = raw.readReceipts as unknown[];
    for (const [i, ch] of chunks.entries()) check(record(ch) && ch.ordinal === i && ch.total === chunks.length && typeof ch.content === "string" && digest(ch.content) === ch.sha256 && safeRelative(ch.path), `Tampered content chunk for ${skillId}.`);
    check(receipts.length <= chunks.length, `Too many read receipts for ${skillId}.`);
    receipts.forEach((rc: unknown, i: number) => {
      const c = chunks[i] as Rec;
      check(record(rc) && rc.path === c.path && rc.ordinal === c.ordinal && rc.total === c.total && rc.sha256 === c.sha256 && isRfc3339DateTime(rc.deliveredAt), `Invalid read receipt for ${skillId}.`);
    });
    check(raw.outcome === undefined || ["used", "no-op", "blocked"].includes(raw.outcome as string), `Invalid outcome for ${skillId}.`);
  }

  const artifactsById = new Map<string, Rec>(), artifacts: Rec[] = [];
  for (const [idx, a] of input.artifacts.entries()) {
    if (!record(a)) fail(`artifacts[${idx}] must be an object.`);
    exactKeys(a, ["artifactId", "kind", "path", "sha256", "size", "attributions", "sourceControl"], ["sourcePath", "validatedAs"], `artifacts[${idx}]`);
    check(typeof a.artifactId === "string" && !artifactsById.has(a.artifactId) && typeof a.kind === "string" && a.kind.length > 0 && safeRelative(a.path) && (a.sourcePath === undefined || safeRelative(a.sourcePath))
      && checksum.test(a.sha256 as string) && Number.isInteger(a.size) && (a.size as number) >= 0 && (a.validatedAs === undefined || ["input", "output", "critic-report"].includes(a.validatedAs as string)) && Array.isArray(a.attributions), `Invalid artifact at index ${idx}.`);
    artifactsById.set(a.artifactId as string, a); artifacts.push(a);
    check(record(a.sourceControl) && (a.sourceControl.mode === "git" || a.sourceControl.mode === "non-git"), `Invalid artifact source-control snapshot at index ${idx}.`);
  }

  const artifactIds = new Set(artifactsById.keys());
  let activeCount = 0;
  for (const rawLedger of ledgers) {
    const skillId = rawLedger.skillId as string, contractSteps = (rawLedger.contract as ExecutionContractV2).steps;
    check((rawLedger.steps as unknown[]).length === contractSteps.length, `Step snapshot mismatch for ${skillId}.`);
    (rawLedger.steps as unknown[]).forEach((step, idx) => {
      if (!record(step)) fail(`Step snapshot mismatch for ${skillId} at index ${idx}.`);
      const { status: _s, attempts: _a, ...snapshot } = step;
      check(isDeepStrictEqual(snapshot, contractSteps[idx]), `Step snapshot mismatch for ${skillId} at index ${idx}.`);
      check(stepStatuses.has(step.status as string) && Array.isArray(step.attempts), `Invalid step for ${skillId}.`);
      assertAttempts(skillId, step, artifactIds);
      if (step.status === "active") activeCount += 1;
    });
    assertVerificationReports(skillId, rawLedger, artifactsById);
    assertLedgerLifecycle(skillId, rawLedger);
  }
  check(activeCount <= 1, "Only one strict step may be active.");
  assertArtifactsGraph(artifacts, ledgerBySkillId);
  assertAggregateRunState(input, ledgers, activeCount);
};

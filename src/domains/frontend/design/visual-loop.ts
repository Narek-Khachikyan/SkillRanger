import type { VerificationFinding } from "../../../runtime/types.ts";
import { assertValidDesignExecutionTrace, createDesignExecutionTrace, validateMaterialVisualExecution, type DesignExecutionTrace } from "./execution-trace.ts";
import type { LoadedRecipeExamplePack } from "./example-types.ts";
import type { DesignExecutionPolicy } from "./policy-types.ts";
import type { DesignDirection } from "./types.ts";
import type { VisualRun, VisualRunEvent, VisualRunState } from "./visual-loop-types.ts";
import { assertNonEmpty, assertOnlyKeys, digestPattern, hasHardFailure, isNonNegInt, isRecord, sha256Digest } from "./validate-utils.ts";

const activeTransitions: Record<Exclude<VisualRunState, "verified" | "failed" | "blocked">, VisualRunEvent["type"][]> = {
  "policy-resolved": ["directions-validated"],
  "directions-valid": ["implementation-recorded"],
  implemented: ["initial-evidence-recorded"],
  "initial-evidence-captured": ["critique-recorded"],
  critiqued: ["repair-requested", "no-repair-needed"],
  "repair-requested": ["repair-recorded"],
  "no-repair-needed": ["recheck-evidence-recorded"],
  repaired: ["recheck-evidence-recorded"],
  "recheck-evidence-captured": ["final-audit-recorded"],
  "final-audited": ["verification-recorded"],
};

const transitionByState: Record<VisualRunState, VisualRunEvent["type"][]> = {
  ...(Object.fromEntries(Object.entries(activeTransitions).map(([s, evs]) => [s, [...evs, "blocked", "failed"]])) as Record<Exclude<VisualRunState, "verified" | "failed" | "blocked">, VisualRunEvent["type"][]>),
  verified: [], failed: [], blocked: [],
};

const targetStateByEvent: Record<VisualRunEvent["type"], VisualRunState> = {
  "directions-validated": "directions-valid", "implementation-recorded": "implemented",
  "initial-evidence-recorded": "initial-evidence-captured", "critique-recorded": "critiqued",
  "repair-requested": "repair-requested", "no-repair-needed": "no-repair-needed", "repair-recorded": "repaired",
  "recheck-evidence-recorded": "recheck-evidence-captured", "final-audit-recorded": "final-audited",
  "verification-recorded": "verified", blocked: "blocked", failed: "failed",
};

const extraEventFields: Record<VisualRunEvent["type"], string[]> = {
  "directions-validated": ["variantIds", "traceId"], "implementation-recorded": ["implementations"],
  "initial-evidence-recorded": ["evidenceId"], "critique-recorded": ["critiqueId", "selectedVariantId", "repairFindingCount"],
  "repair-requested": ["repairId"], "no-repair-needed": [], "repair-recorded": ["repairId", "implementationArtifact"],
  "recheck-evidence-recorded": ["evidenceId"], "final-audit-recorded": ["reportPath"],
  "verification-recorded": ["outcome", "reportPath"], blocked: [], failed: [],
};

export const digestDesignExecutionPolicy = (policy: DesignExecutionPolicy): string => sha256Digest(policy);

const rfc3339 = (value: unknown, label: string) => {
  assertNonEmpty(value, label);
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!m) throw new Error(`${label} must be an RFC 3339 timestamp`);
  const [, y, mo, d, h, mi, s, , oh, om] = m;
  const ok = Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= new Date(Date.UTC(Number(y), Number(mo), 0)).getUTCDate()
    && Number(h) <= 23 && Number(mi) <= 59 && Number(s) <= 60 && (oh === undefined || (Number(oh) <= 23 && Number(om) <= 59));
  if (!ok) throw new Error(`${label} must be an RFC 3339 timestamp`);
};

const validateStringIds = (value: unknown, label: string, unique = false) => {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  value.forEach((e) => assertNonEmpty(e, `${label} entry`));
  if (unique && new Set(value).size !== value.length) throw new Error(`${label} must contain unique variant ids`);
};

const validateImplementationRefs = (value: unknown, prefix: string): string[] => {
  if (!Array.isArray(value)) throw new Error(`${prefix}s must be an array`);
  return value.map((impl) => {
    if (!isRecord(impl)) throw new Error(`${prefix} reference must be an object`);
    assertOnlyKeys(impl, ["variantId", "artifactId"], `${prefix} reference`);
    assertNonEmpty(impl.variantId, `${prefix} variant id`);
    assertNonEmpty(impl.artifactId, `${prefix} artifact id`);
    return impl.variantId;
  });
};

const inv: (condition: unknown, message: string) => asserts condition = (condition, message) => {
  if (!condition) throw new Error(`Visual run snapshot invariant failed: ${message}`);
};

const validateStoredRun = (run: VisualRun, policy: DesignExecutionPolicy) => {
  if (run?.schemaVersion !== "1.0") throw new Error("visual run schemaVersion must be 1.0");
  assertOnlyKeys(run, ["schemaVersion", "id", "policyPath", "policyDigest", "state", "variantIds", "selectedVariantId", "executionTrace", "critiqueRepairFindingCount", "artifacts", "history"], "visual run");
  assertNonEmpty(run.id, "visual run id");
  assertNonEmpty(run.policyPath, "visual run policy path");
  if (!digestPattern.test(run.policyDigest)) throw new Error("visual run policy digest is invalid");
  if (!Object.hasOwn(transitionByState, run.state)) throw new Error("visual run state is invalid");
  validateStringIds(run.variantIds, "visual run variant ids", true);
  if (run.selectedVariantId !== undefined) {
    assertNonEmpty(run.selectedVariantId, "visual run selected variant id");
    if (!run.variantIds.includes(run.selectedVariantId)) throw new Error("visual run selected variant is stale");
  }
  if (run.executionTrace !== undefined) assertValidDesignExecutionTrace(run.executionTrace);
  if (run.critiqueRepairFindingCount !== undefined && !isNonNegInt(run.critiqueRepairFindingCount)) throw new Error("visual run critique repair finding count must be a non-negative integer");
  if (!isRecord(run.artifacts)) throw new Error("visual run artifacts must be an object");
  const artFields = ["initialEvidenceId", "critiqueId", "repairId", "repairImplementationArtifact", "recheckEvidenceId", "finalAuditReportPath", "verificationReportPath"] as const;
  assertOnlyKeys(run.artifacts, ["implementations", ...artFields], "visual run artifacts");
  for (const f of artFields) if (run.artifacts[f] !== undefined) assertNonEmpty(run.artifacts[f], `visual run artifact ${f}`);
  if (run.artifacts.implementations !== undefined) {
    const ids = validateImplementationRefs(run.artifacts.implementations, "visual run implementation");
    if (new Set(ids).size !== ids.length) throw new Error("visual run implementation variant ids must be unique");
    if (ids.some((id) => !run.variantIds.includes(id))) throw new Error("visual run implementation variant reference is stale");
  }
  if (!Array.isArray(run.history)) throw new Error("visual run history must be an array");
  const eventIds: string[] = [];
  for (const e of run.history) {
    if (!isRecord(e)) throw new Error("visual run history entry must be an object");
    assertOnlyKeys(e, ["state", "at", "eventId"], "visual run history entry");
    if (!Object.hasOwn(transitionByState, e.state as string)) throw new Error("visual run history state is invalid");
    rfc3339(e.at, "visual run history timestamp");
    if (e.eventId !== undefined) { assertNonEmpty(e.eventId, "visual run history event id"); eventIds.push(e.eventId); }
  }
  if (new Set(eventIds).size !== eventIds.length) throw new Error("visual run history event ids must be unique");

  inv(run.history.length > 0, "history must be non-empty");
  inv(run.history[0].state === "policy-resolved", "history must start at policy-resolved");
  inv(run.history.at(-1)?.state === run.state, "history tail must equal the current state");
  for (let i = 1; i < run.history.length; i += 1) {
    const prev = run.history[i - 1].state, curr = run.history[i].state;
    inv(transitionByState[prev].map((t) => targetStateByEvent[t]).includes(curr), `illegal history transition ${prev} -> ${curr}`);
    inv(run.history[i].eventId !== undefined, "transition history entries require event ids");
  }

  const states = new Set(run.history.map(({ state }) => state));
  const reached = (...s: VisualRunState[]) => s.some((x) => states.has(x));
  const postCrit: VisualRunState[] = ["repair-requested", "no-repair-needed", "repaired", "recheck-evidence-captured", "final-audited", "verified"];
  const implIds = run.artifacts.implementations?.map(({ variantId }) => variantId) ?? [];

  inv(reached("directions-valid", "implemented", "initial-evidence-captured", "critiqued", ...postCrit) ? run.variantIds.length === policy.variantLimit : run.variantIds.length === 0, "variant ids must match the resolved policy after directions validation");
  inv(reached("implemented", "initial-evidence-captured", "critiqued", ...postCrit) ? implIds.length === run.variantIds.length && implIds.every((id) => run.variantIds.includes(id)) : run.artifacts.implementations === undefined, "implementations must exactly cover variants from implemented onward");
  inv(reached("initial-evidence-captured", "critiqued", ...postCrit) ? run.artifacts.initialEvidenceId !== undefined : run.artifacts.initialEvidenceId === undefined, "initial evidence presence must match history");
  inv(reached("critiqued", ...postCrit) ? run.artifacts.critiqueId !== undefined && run.critiqueRepairFindingCount !== undefined : run.artifacts.critiqueId === undefined && run.critiqueRepairFindingCount === undefined && run.selectedVariantId === undefined, "critique artifacts and finding count must match history");
  inv(!reached(...postCrit) || (run.selectedVariantId !== undefined && run.variantIds.includes(run.selectedVariantId)), "selected decision states require a current selected variant");
  inv(reached("repair-requested", "repaired") ? run.artifacts.repairId !== undefined : run.artifacts.repairId === undefined, "repair request artifact must match the repair path");
  inv(states.has("repaired") ? run.artifacts.repairImplementationArtifact !== undefined : run.artifacts.repairImplementationArtifact === undefined, "repair implementation artifact must match the repaired path");
  if (states.has("no-repair-needed")) {
    inv(policy.profile !== "constrained", "constrained policy cannot use no-repair-needed");
    inv(run.critiqueRepairFindingCount === 0, "no-repair-needed requires zero critic repair findings");
  }
  inv(reached("recheck-evidence-captured", "final-audited", "verified") ? run.artifacts.recheckEvidenceId !== undefined && run.artifacts.recheckEvidenceId !== run.artifacts.initialEvidenceId : run.artifacts.recheckEvidenceId === undefined, "recheck evidence must be present and fresh only after recheck");
  inv(reached("final-audited", "verified") ? run.artifacts.finalAuditReportPath !== undefined : run.artifacts.finalAuditReportPath === undefined, "final audit report path must match history");
  inv(states.has("verified") ? run.artifacts.verificationReportPath !== undefined : run.artifacts.verificationReportPath === undefined, "verification report path must match verified history");
};

export const assertValidVisualRunSnapshot = (run: VisualRun, policy: DesignExecutionPolicy): void => validateStoredRun(run, policy);

const validateEventPayload = (event: VisualRunEvent) => {
  if (!event || typeof event !== "object" || !Object.hasOwn(targetStateByEvent, event.type)) throw new Error("visual run event type is invalid");
  assertOnlyKeys(event, ["type", "id", "at", ...extraEventFields[event.type]], "visual run event");
  assertNonEmpty(event.id, "visual run event id");
  rfc3339(event.at, "visual run event timestamp");
  switch (event.type) {
    case "directions-validated": validateStringIds(event.variantIds, "directions variant ids", true); if (event.traceId !== undefined) assertNonEmpty(event.traceId, "visual execution trace id"); break;
    case "implementation-recorded": validateImplementationRefs(event.implementations, "implementation"); break;
    case "initial-evidence-recorded": case "recheck-evidence-recorded": assertNonEmpty(event.evidenceId, "evidence id"); break;
    case "critique-recorded": assertNonEmpty(event.critiqueId, "critique id"); if (event.selectedVariantId !== undefined) assertNonEmpty(event.selectedVariantId, "selected variant id"); break;
    case "repair-requested": assertNonEmpty(event.repairId, "repair id"); break;
    case "repair-recorded": assertNonEmpty(event.repairId, "repair id"); assertNonEmpty(event.implementationArtifact, "repair implementation artifact"); break;
    case "final-audit-recorded": case "verification-recorded": assertNonEmpty(event.reportPath, "report path"); break;
  }
};

export const allowedVisualRunEvents = (state: VisualRunState): string[] => [...transitionByState[state]];

export const createVisualRun = (input: { id: string; policyPath: string; policy: DesignExecutionPolicy; executionTrace?: DesignExecutionTrace }): VisualRun => {
  assertOnlyKeys(input, ["id", "policyPath", "policy", "executionTrace"], "visual run input");
  assertNonEmpty(input.id, "visual run id");
  assertNonEmpty(input.policyPath, "visual run policy path");
  if (input.executionTrace !== undefined) assertValidDesignExecutionTrace(input.executionTrace);
  return {
    schemaVersion: "1.0", id: input.id, policyPath: input.policyPath, policyDigest: digestDesignExecutionPolicy(input.policy),
    state: "policy-resolved", variantIds: [], ...(input.executionTrace ? { executionTrace: { ...input.executionTrace } } : {}),
    artifacts: {}, history: [{ state: "policy-resolved", at: "1970-01-01T00:00:00.000Z" }],
  };
};

const validateEvent = (run: VisualRun, event: VisualRunEvent, policy: DesignExecutionPolicy) => {
  if (run?.policyDigest !== digestDesignExecutionPolicy(policy)) throw new Error("Visual run policy digest mismatch.");
  validateStoredRun(run, policy);
  validateEventPayload(event);
  if (!transitionByState[run.state].includes(event.type)) throw new Error(`${event.type} is not allowed from ${run.state}`);

  if (event.type === "directions-validated") {
    if (event.variantIds.length !== policy.variantLimit) throw new Error(`${policy.profile} policy requires ${policy.variantLimit} variants`);
    if (new Set(event.variantIds).size !== event.variantIds.length) throw new Error("directions must contain unique variant ids");
    if (run.executionTrace && event.traceId !== run.executionTrace.id) throw new Error("directions must reference the current material execution trace");
    if (!run.executionTrace && event.traceId !== undefined) throw new Error("directions cannot reference a material execution trace on a legacy visual run");
  } else if (event.type === "implementation-recorded") {
    const ids = event.implementations.map(({ variantId }) => variantId);
    if (new Set(ids).size !== ids.length) throw new Error("implementations must contain unique variant ids");
    if (ids.length !== run.variantIds.length || !ids.every((id) => run.variantIds.includes(id))) throw new Error("implementations must exactly cover all validated variants");
  } else if (event.type === "critique-recorded") {
    if (event.selectedVariantId !== undefined && !run.variantIds.includes(event.selectedVariantId)) throw new Error("selected variant must belong to the validated variants");
    if (!isNonNegInt(event.repairFindingCount)) throw new Error("repair finding count must be a non-negative integer");
  } else if (event.type === "no-repair-needed") {
    if (policy.profile === "constrained") throw new Error("constrained requires a corrective pass");
    if (run.critiqueRepairFindingCount !== 0) throw new Error("no-repair-needed requires a critique with zero repair findings");
  } else if (event.type === "repair-recorded" && event.repairId !== run.artifacts.repairId) throw new Error("repair-recorded must match the requested repair id");
  else if (event.type === "recheck-evidence-recorded" && event.evidenceId === run.artifacts.initialEvidenceId) throw new Error("recheck requires fresh evidence");
  else if (event.type === "verification-recorded" && event.outcome !== "verified") throw new Error("verification-recorded requires a verified outcome");
  if ((event.type === "repair-requested" || event.type === "no-repair-needed") && (run.selectedVariantId === undefined || !run.variantIds.includes(run.selectedVariantId))) {
    throw new Error("a selected variant is required before a repair decision");
  }
};

export const applyVisualRunEvent = (run: VisualRun, event: VisualRunEvent, policy: DesignExecutionPolicy): VisualRun => {
  validateEvent(run, event, policy);
  const targetState = targetStateByEvent[event.type];
  const next: VisualRun = {
    ...run, state: targetState, variantIds: [...run.variantIds],
    ...(run.executionTrace ? { executionTrace: { ...run.executionTrace } } : {}),
    artifacts: { ...run.artifacts, implementations: run.artifacts.implementations?.map((i) => ({ ...i })) },
    history: [...run.history.map((e) => ({ ...e })), { state: targetState, at: event.at, eventId: event.id }],
  };
  switch (event.type) {
    case "directions-validated": next.variantIds = [...event.variantIds]; break;
    case "implementation-recorded": next.artifacts.implementations = event.implementations.map(({ variantId, artifactId }) => ({ variantId, artifactId })); break;
    case "initial-evidence-recorded": next.artifacts.initialEvidenceId = event.evidenceId; break;
    case "critique-recorded": next.artifacts.critiqueId = event.critiqueId; next.selectedVariantId = event.selectedVariantId; next.critiqueRepairFindingCount = event.repairFindingCount; break;
    case "repair-requested": next.artifacts.repairId = event.repairId; break;
    case "repair-recorded": next.artifacts.repairImplementationArtifact = event.implementationArtifact; break;
    case "recheck-evidence-recorded": next.artifacts.recheckEvidenceId = event.evidenceId; break;
    case "final-audit-recorded": next.artifacts.finalAuditReportPath = event.reportPath; break;
    case "verification-recorded": next.artifacts.verificationReportPath = event.reportPath; break;
  }
  return next;
};

export type MaterialVisualExecutionPreparation = { ok: boolean; findings: VerificationFinding[]; run: VisualRun; trace?: DesignExecutionTrace };

export const prepareMaterialVisualExecution = (input: {
  id: string; policyPath: string; policy: DesignExecutionPolicy; directionPath: string; examplePackPath: string;
  direction: DesignDirection; examplePack?: LoadedRecipeExamplePack; brief?: unknown; blockedAt?: string;
}): MaterialVisualExecutionPreparation => {
  const findings = validateMaterialVisualExecution({ brief: input.brief ?? {}, direction: input.direction, examplePack: input.examplePack, policy: input.policy, requireTrace: false });
  const baseRun = createVisualRun({ id: input.id, policyPath: input.policyPath, policy: input.policy });
  if (hasHardFailure(findings)) {
    return { ok: false, findings, run: applyVisualRunEvent(baseRun, { type: "blocked", id: `${input.id}:blocked`, at: input.blockedAt ?? new Date().toISOString() }, input.policy) };
  }
  if (!input.examplePack) throw new Error("Material visual execution passed validation without a loaded example pack");
  const trace = createDesignExecutionTrace({ id: `${input.id}:trace`, directionPath: input.directionPath, examplePackPath: input.examplePackPath, direction: input.direction, examplePack: input.examplePack, policy: input.policy });
  return { ok: true, findings, trace, run: createVisualRun({ id: input.id, policyPath: input.policyPath, policy: input.policy, executionTrace: trace }) };
};

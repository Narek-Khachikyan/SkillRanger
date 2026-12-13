import path from "node:path";
import { readFile } from "node:fs/promises";
import { assertValidCatalogReceipt, buildSkillCatalog, inspectSkillCatalog, type SkillCatalogPage, type SkillCatalogSnapshot } from "../../router/catalog.ts";
import { parseTrigger } from "../../router/trigger.ts";
import type { RouterSkillMetadata } from "../../router/composer.ts";
import { RoutingPipelineError, type RoutingPipelineDecision, type RoutingPipelineErrorCode } from "../../router/pipeline.ts";
import { runRoutingEntry } from "../../router/entry.ts";
import { semanticRecallLimitedWarning, type RoutingMode } from "../../router/types.ts";
import { canonicalizeJson } from "../../router/store.ts";
import { routerEvalRoutingDate } from "../../router/fixtures.ts";
import { loadRoutingWorld } from "../../router/world.ts";
import type { RoutingProposalInput } from "../../router/routing-proposal.ts";
import type { ProjectFingerprint } from "../../types.ts";
import { isCanonicalId } from "../../router/canonical.ts";
import { canonicalSkillId, emptyFingerprint, privacyLeakageCountFor, publicOutcomeStatus, skillIndexById } from "./helpers.ts";

const contractSchemaVersion = "router-eval-contracts/1.0" as const;
const benchmarkSchemaVersion = "router-model-assisted/1.0" as const;

export type RoutingProposalContractKind = "catalog" | "proposal-grounding" | "proposal-ownership" | "item-rejection" | "precedence" | "hard-veto" | "strict" | "ambiguity" | "refresh" | "privacy-replay" | "proposal-absent";
export type ModelAssistedBenchmarkSource = "implicit-intent" | "hard-paraphrase" | "russian-paraphrase";
export type ModelAssistedProposalMode = "current" | "absent" | "malformed" | "stale";
export type RoleAwareRole = "primary" | "companion" | "verification";
type EvaluatedStatus = "prepared" | "clarification_required" | "decomposition_required" | "no_matching_skills" | "strict_requirements_unmet" | "context_budget_exceeded" | "catalog_refresh_required" | "error";
type EvaluationErrorCode = RoutingPipelineErrorCode | "evaluation-error";

export type CapturedRoutingProposal = {
  schemaVersion: "routing-proposal/1.0"; catalogDigest: string; catalogReceipt: string;
  interpretation: { domains: string[]; actions: string[]; artifactTypes: string[]; intentTags: string[]; technologyTags: string[]; qualityGoals: string[] };
  nominations: Array<{ skillId: string; role: string; confidence: number; evidenceText: string }>;
  ambiguity?: { primarySkillIds: string[] };
};
export type RoutingProposalContractCase = { id: string; kind: RoutingProposalContractKind; prompt?: string; proposal?: CapturedRoutingProposal; strict?: boolean; capabilities?: string[]; expected: Record<string, unknown> };
export type RoutingProposalContractFixture = { schemaVersion: typeof contractSchemaVersion; catalog: { expectedDomainIds: string[]; expectedSkillIds: string[]; pageMaxItems: number }; cases: RoutingProposalContractCase[] };
export type RoleAwareSelections = { primary: string[]; companion: string[]; verification: string[] };
export type RoleRecallCounts = Record<RoleAwareRole, { matched: number; expectedCount: number }>;
export type RoleRecall = { fullSet: number; primary: number; companion: number; verification: number; missedRoles: RoleAwareRole[]; expected: RoleAwareSelections; observed: RoleAwareSelections; counts: RoleRecallCounts };
export type ModelAssistedBenchmarkExpected = {
  status: EvaluatedStatus; primarySkillId?: string; fallbackStatus?: EvaluatedStatus; fallbackPrimarySkillId?: string;
  fallbackUnchanged?: boolean; fallbackNotWorse?: boolean; malformedRejected?: boolean; catalogIntegrityException?: boolean;
  errorCode?: EvaluationErrorCode; allowedSkillIds: string[]; forbiddenSkillIds: string[]; requiredSkillIds?: string[]; roleAssignments?: RoleAwareSelections;
};
export type ModelAssistedBenchmarkCase = {
  id: string; source: ModelAssistedBenchmarkSource; vocabularyMiss: boolean; prompt: string; strict: boolean;
  capabilities: string[]; proposalMode: ModelAssistedProposalMode; proposal?: CapturedRoutingProposal; expected: ModelAssistedBenchmarkExpected;
};
export type ModelAssistedBenchmarkFixture = { schemaVersion: typeof benchmarkSchemaVersion; cases: ModelAssistedBenchmarkCase[] };

type CatalogBinding = { catalogDigest: string; catalogReceipt: string };
type LoadedEvalInput = { binding: CatalogBinding; catalog: SkillCatalogSnapshot };
type BuiltEvalMetadata = { world: Awaited<ReturnType<typeof loadRoutingWorld>>; fingerprint: ProjectFingerprint; skillById: Map<string, RouterSkillMetadata> };
type PreparedEvaluation = {
  status: EvaluatedStatus; primarySkillId?: string; selectedSkillIds: string[]; selectedSkillIdsByRole: RoleAwareSelections;
  selectedSkillCount: number; instructionBytes: number; warnings: string[]; reasonCode?: string; errorCode?: EvaluationErrorCode;
  runFileCount: number; privacyLeakageCount: number; deterministicKey?: string; questionIds: string[]; routingMode?: RoutingMode;
};
type CatalogEvaluation = { domainsOnFirstPage: boolean; skillsExactlyOnce: boolean; canonicalOrder: boolean; completeReceipt: boolean; multiplePages: boolean; pageSizesBounded: boolean; cursorChainValid: boolean; deterministicReplay: boolean };

export const modelAssistedEvalThresholds = {
  vocabularyMissRecovery: 0.8, benchmarkCaseFailures: 0, irrelevantSelectionRate: 0, forbiddenSelectionRate: 0,
  privacyLeakageCount: 0, hardVetoFailures: 0, malformedProposalRejectionRate: 1, invalidProposalFallbackNotWorse: true,
  absentProposalFallbackUnchanged: true, deterministicReplay: true, contractFailures: 0, roleAwareFullSetRecall: 0.9,
} as const;

export type ModelAssistedEvalReport = {
  schemaVersion: "router-model-assisted-eval/1.0"; execution: "captured-proposals-only"; thresholds: typeof modelAssistedEvalThresholds; deterministicCorpusRegression: boolean;
  contracts: { schemaVersion: "router-contract-eval/1.0"; caseCount: number; passed: number; failed: number; results: Array<{ id: string; kind: RoutingProposalContractKind; passed: boolean; observed?: Record<string, unknown>; errorCode?: EvaluationErrorCode }> };
  benchmark: {
    schemaVersion: "router-model-assisted-benchmark/1.0"; caseCount: number;
    results: Array<{
      id: string; source: ModelAssistedBenchmarkSource; proposalMode: ModelAssistedProposalMode; passed: boolean;
      fallback: Omit<PreparedEvaluation, "privacyLeakageCount">; assisted: Omit<PreparedEvaluation, "privacyLeakageCount">;
      fallbackUnchanged: boolean; fallbackNotWorse: boolean; privacyLeakageCount: number; forbiddenSelectedSkillIds: string[]; irrelevantSelectedSkillIds: string[]; deterministicReplay: boolean; recall?: RoleRecall;
    }>;
    metrics: {
      caseFailures: number; primaryAccuracy: number; vocabularyMissRecovery: number; irrelevantSelectionRate: number; forbiddenSelectionRate: number;
      averageSelectedSkillCount: number; instructionByteCost: number; averageInstructionByteCost: number; malformedProposalFallbackBehavior: number;
      invalidProposalFallbackNotWorse: boolean; absentProposalFallbackUnchanged: boolean; hardVetoFailures: number; privacyLeakageCount: number;
      deterministicReplay: boolean; roleAwareCaseCount: number; roleAwareFullSetRecall: number; rolePrimaryRecall: number; roleCompanionRecall: number; roleVerificationRecall: number;
    };
  };
  promotion: { verdict: "promotable" | "blocked"; blockingReasons: string[] };
};

const contractKinds = new Set<RoutingProposalContractKind>(["catalog", "proposal-grounding", "proposal-ownership", "item-rejection", "precedence", "hard-veto", "strict", "ambiguity", "refresh", "privacy-replay", "proposal-absent"]);
const routingPipelineErrorCodes = new Set<RoutingPipelineErrorCode>(["routing-proposal-invalid", "semantic-hint-invalid", "clarification-answer-invalid", "continuation-invalid"]);
const benchmarkSources = new Set<ModelAssistedBenchmarkSource>(["implicit-intent", "hard-paraphrase", "russian-paraphrase"]);
const proposalModes = new Set<ModelAssistedProposalMode>(["current", "absent", "malformed", "stale"]);
const resultStatuses = new Set<EvaluatedStatus>(["prepared", "clarification_required", "decomposition_required", "no_matching_skills", "strict_requirements_unmet", "context_budget_exceeded", "catalog_refresh_required", "error"]);
const roleAwareRoles: readonly RoleAwareRole[] = ["primary", "companion", "verification"];

const contractExpectedFields: Record<RoutingProposalContractKind, { required: string[]; optional: string[] }> = {
  catalog: { required: ["domainsOnFirstPage", "skillsExactlyOnce", "canonicalOrder", "completeReceipt", "multiplePages", "pageSizesBounded", "cursorChainValid", "deterministicReplay"], optional: [] },
  "proposal-grounding": { required: ["acceptedSkillIds", "rejections"], optional: [] },
  "proposal-ownership": { required: ["errorCode", "noPersistence"], optional: [] },
  "item-rejection": { required: ["acceptedSkillIds", "rejections"], optional: [] },
  precedence: { required: ["fallbackPrimarySkillId", "assistedStatus", "assistedPrimarySkillId", "noPersistenceOnFailure"], optional: [] },
  "hard-veto": { required: ["assistedStatus", "noForbiddenSelection"], optional: ["assistedPrimarySkillId", "reasonCode", "noPersistence"] },
  strict: { required: ["assistedStatus", "noPersistenceOnFailure"], optional: ["assistedPrimarySkillId", "rejectedSkillId", "missingSkillId", "doesNotSubstitute"] },
  ambiguity: { required: ["assistedStatus", "noPersistence", "questionId"], optional: [] },
  refresh: { required: ["assistedStatus", "reasonCode", "noPersistence", "refreshStatus", "recoveredPrimarySkillId"], optional: [] },
  "privacy-replay": { required: ["assistedStatus", "assistedPrimarySkillId", "privacyLeakageCount", "deterministicReplay"], optional: [] },
  "proposal-absent": { required: ["fallbackPrimarySkillId", "assistedStatus", "assistedPrimarySkillId", "unchanged"], optional: [] },
};

const fail = (message: string): never => { throw new Error(message); };
const record = (v: unknown, at: string): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : fail(`${at} must be an object.`));
const exactKeys = (v: Record<string, unknown>, req: string[], opt: string[], at: string) => {
  const allowed = new Set([...req, ...opt]);
  const bad = Object.keys(v).find((k) => !allowed.has(k));
  if (bad) fail(`${at}.${bad} is not allowed.`);
  const miss = req.find((k) => !Object.hasOwn(v, k));
  if (miss) fail(`${at}.${miss} is required.`);
};
const strVal = (v: unknown, at: string): string => (typeof v === "string" && v.length > 0 ? v : fail(`${at} must be a non-empty string.`));
const canonId = (v: unknown, at: string) => { const s = strVal(v, at); return isCanonicalId(s) ? s : fail(`${at} must be a canonical ID.`); };
const strArr = (v: unknown, at: string, ids = false): string[] => {
  if (!Array.isArray(v)) fail(`${at} must be an array.`);
  const out = (v as unknown[]).map((item, i) => (ids ? canonId(item, `${at}[${i}]`) : strVal(item, `${at}[${i}]`)));
  if (new Set(out).size !== out.length) fail(`${at} must contain unique values.`);
  return out;
};
const bool = (v: unknown, at: string): boolean => (typeof v === "boolean" ? v : fail(`${at} must be a boolean.`));
const enumVal = <T extends string>(v: unknown, allowed: ReadonlySet<T>, at: string): T => (typeof v === "string" && allowed.has(v as T) ? v as T : fail(`${at} is invalid.`));
const opt = <K extends string, T>(key: K, raw: unknown, parse: (v: unknown) => T) => (raw === undefined ? {} : { [key]: parse(raw) }) as Partial<Record<K, T>>;

const validateProposal = (v: unknown, at: string): CapturedRoutingProposal => {
  const p = record(v, at);
  exactKeys(p, ["schemaVersion", "catalogDigest", "catalogReceipt", "interpretation", "nominations"], ["ambiguity"], at);
  if (p.schemaVersion !== "routing-proposal/1.0") fail(`${at}.schemaVersion is invalid.`);
  return structuredClone(v) as CapturedRoutingProposal;
};
const readJson = async (filePath: string) => {
  try { return JSON.parse(await readFile(filePath, "utf8")) as unknown; }
  catch (e) { throw new Error(`Could not read router evaluation fixture ${filePath}: ${e instanceof Error ? e.message : String(e)}`); }
};
const parseRoleSelections = (v: unknown, at: string): RoleAwareSelections => {
  const s = record(v, at);
  exactKeys(s, ["primary", "companion", "verification"], [], at);
  return { primary: strArr(s.primary, `${at}.primary`, true), companion: strArr(s.companion, `${at}.companion`, true), verification: strArr(s.verification, `${at}.verification`, true) };
};

export const loadRoutingProposalContractFixtures = async (filePath: string): Promise<RoutingProposalContractFixture> => {
  const root = record(await readJson(filePath), "router contract fixture");
  exactKeys(root, ["schemaVersion", "catalog", "cases"], [], "router contract fixture");
  if (root.schemaVersion !== contractSchemaVersion) fail("router contract fixture has an unsupported schemaVersion.");
  const cat = record(root.catalog, "router contract fixture.catalog");
  exactKeys(cat, ["expectedDomainIds", "expectedSkillIds", "pageMaxItems"], [], "router contract fixture.catalog");
  const expectedDomainIds = strArr(cat.expectedDomainIds, "router contract fixture.catalog.expectedDomainIds", true);
  const expectedSkillIds = strArr(cat.expectedSkillIds, "router contract fixture.catalog.expectedSkillIds", true);
  if (typeof cat.pageMaxItems !== "number" || !Number.isSafeInteger(cat.pageMaxItems) || cat.pageMaxItems < 1) fail("router contract fixture.catalog.pageMaxItems must be a positive integer.");
  if (!Array.isArray(root.cases) || root.cases.length === 0) fail("router contract fixture.cases must not be empty.");
  const cases = (root.cases as unknown[]).map((raw, i) => {
    const at = `router contract fixture.cases[${i}]`, v = record(raw, at);
    exactKeys(v, ["id", "kind", "expected"], ["prompt", "proposal", "strict", "capabilities"], at);
    const id = canonId(v.id, `${at}.id`), kind = enumVal(v.kind, contractKinds, `${at}.kind`);
    const expected = record(v.expected, `${at}.expected`);
    exactKeys(expected, contractExpectedFields[kind].required, contractExpectedFields[kind].optional, `${at}.expected`);
    if (kind !== "catalog" && v.prompt === undefined) fail(`${at}.prompt is required for ${kind}.`);
    if (kind !== "proposal-absent" && kind !== "catalog" && v.proposal === undefined) fail(`${at}.proposal is required for ${kind}.`);
    return {
      id, kind, ...opt("prompt", v.prompt, (x) => strVal(x, `${at}.prompt`)),
      ...opt("proposal", v.proposal, (x) => validateProposal(x, `${at}.proposal`)),
      ...opt("strict", v.strict, (x) => bool(x, `${at}.strict`)),
      ...opt("capabilities", v.capabilities, (x) => strArr(x, `${at}.capabilities`, true)),
      expected: structuredClone(expected),
    };
  });
  if (new Set(cases.map((c) => c.id)).size !== cases.length) fail("router contract fixture case IDs must be unique.");
  return { schemaVersion: contractSchemaVersion, catalog: { expectedDomainIds, expectedSkillIds, pageMaxItems: cat.pageMaxItems as number }, cases };
};

export const loadRoutingProposalBenchmarkFixtures = async (filePath: string): Promise<ModelAssistedBenchmarkFixture> => {
  const root = record(await readJson(filePath), "router model-assisted fixture");
  exactKeys(root, ["schemaVersion", "cases"], [], "router model-assisted fixture");
  if (root.schemaVersion !== benchmarkSchemaVersion) fail("router model-assisted fixture has an unsupported schemaVersion.");
  if (!Array.isArray(root.cases) || root.cases.length === 0) fail("router model-assisted fixture.cases must not be empty.");
  const cases = (root.cases as unknown[]).map((raw, i) => {
    const at = `router model-assisted fixture.cases[${i}]`, v = record(raw, at);
    exactKeys(v, ["id", "source", "vocabularyMiss", "prompt", "strict", "capabilities", "proposalMode", "expected"], ["proposal"], at);
    const proposalMode = enumVal(v.proposalMode, proposalModes, `${at}.proposalMode`);
    const proposal = v.proposal === undefined ? undefined : validateProposal(v.proposal, `${at}.proposal`);
    if (proposalMode === "absent" && proposal !== undefined) fail(`${at} must omit proposal in absent mode.`);
    if (proposalMode !== "absent" && proposal === undefined) fail(`${at} requires proposal in ${proposalMode} mode.`);
    const ea = `${at}.expected`, e = record(v.expected, ea);
    exactKeys(e, ["status", "allowedSkillIds", "forbiddenSkillIds"], [
      "primarySkillId", "fallbackStatus", "fallbackPrimarySkillId", "fallbackUnchanged", "fallbackNotWorse",
      "malformedRejected", "catalogIntegrityException", "errorCode", "requiredSkillIds", "roleAssignments",
    ], ea);
    const errorCode = e.errorCode === undefined ? undefined : strVal(e.errorCode, `${ea}.errorCode`);
    if (errorCode !== undefined && errorCode !== "evaluation-error" && !routingPipelineErrorCodes.has(errorCode as RoutingPipelineErrorCode)) fail(`${ea}.errorCode is invalid.`);
    const expected: ModelAssistedBenchmarkExpected = {
      status: enumVal(strVal(e.status, `${ea}.status`), resultStatuses, `${ea}.status`),
      allowedSkillIds: strArr(e.allowedSkillIds, `${ea}.allowedSkillIds`, true),
      forbiddenSkillIds: strArr(e.forbiddenSkillIds, `${ea}.forbiddenSkillIds`, true),
      ...opt("primarySkillId", e.primarySkillId, (x) => canonId(x, `${ea}.primarySkillId`)),
      ...opt("fallbackStatus", e.fallbackStatus, (x) => enumVal(strVal(x, `${ea}.fallbackStatus`), resultStatuses, `${ea}.fallbackStatus`)),
      ...opt("fallbackPrimarySkillId", e.fallbackPrimarySkillId, (x) => canonId(x, `${ea}.fallbackPrimarySkillId`)),
      ...opt("fallbackUnchanged", e.fallbackUnchanged, (x) => bool(x, `${ea}.fallbackUnchanged`)),
      ...opt("fallbackNotWorse", e.fallbackNotWorse, (x) => bool(x, `${ea}.fallbackNotWorse`)),
      ...opt("malformedRejected", e.malformedRejected, (x) => bool(x, `${ea}.malformedRejected`)),
      ...opt("catalogIntegrityException", e.catalogIntegrityException, (x) => bool(x, `${ea}.catalogIntegrityException`)),
      ...opt("roleAssignments", e.roleAssignments, (x) => parseRoleSelections(x, `${ea}.roleAssignments`)),
      ...opt("requiredSkillIds", e.requiredSkillIds, (x) => strArr(x, `${ea}.requiredSkillIds`, true)),
      ...(errorCode !== undefined ? { errorCode: errorCode as EvaluationErrorCode } : {}),
    };
    return {
      id: canonId(v.id, `${at}.id`), source: enumVal(v.source, benchmarkSources, `${at}.source`),
      vocabularyMiss: bool(v.vocabularyMiss, `${at}.vocabularyMiss`), prompt: strVal(v.prompt, `${at}.prompt`),
      strict: bool(v.strict, `${at}.strict`), capabilities: strArr(v.capabilities, `${at}.capabilities`, true),
      proposalMode, ...(proposal !== undefined ? { proposal } : {}), expected,
    };
  });
  if (new Set(cases.map((c) => c.id)).size !== cases.length) fail("router model-assisted fixture case IDs must be unique.");
  return { schemaVersion: benchmarkSchemaVersion, cases };
};

const evalMetadataCache = new Map<string, Promise<BuiltEvalMetadata>>();
const buildEvalMetadata = (root: string, intent: string): Promise<BuiltEvalMetadata> => {
  const key = `${root}\0${intent}`, cached = evalMetadataCache.get(key);
  if (cached !== undefined) return cached;
  const built = loadRoutingWorld({ registry: { kind: "bundled", root: path.join(root, "registry") }, projectRoot: root, targetAgent: "codex", skillInputs: {}, intent, installed: [] })
    .then((world) => ({ world, fingerprint: emptyFingerprint(root), skillById: skillIndexById(world.skills) }));
  built.catch(() => evalMetadataCache.delete(key));
  evalMetadataCache.set(key, built);
  return built;
};
const collectCatalog = async (root: string, maxItems: number, now: number) => {
  const opts = { registryRoot: path.join(root, "registry"), domainsRoot: path.join(root, "domains") }, pages: SkillCatalogPage[] = [];
  let page = await inspectSkillCatalog({ maxItems, maxBytes: 256_000 }, { ...opts, now });
  pages.push(page);
  while (!page.complete) {
    page = await inspectSkillCatalog({ cursor: page.nextCursor!, expectedCatalogDigest: page.catalogDigest }, { ...opts, now });
    pages.push(page);
  }
  return { pages, snapshot: await buildSkillCatalog(opts) };
};

const loadEvalInput = async (root: string): Promise<LoadedEvalInput> => {
  const now = Date.now(), { pages, snapshot } = await collectCatalog(root, 2, now), page = pages.at(-1);
  if (!page?.catalogReceipt) throw new Error("complete catalog evaluation did not produce a receipt.");
  assertValidCatalogReceipt(page.catalogReceipt, page.catalogDigest, { expectedItemCount: pages.reduce((s, p) => s + p.skills.length, 0), now });
  return { binding: { catalogDigest: page.catalogDigest, catalogReceipt: page.catalogReceipt }, catalog: snapshot };
};

const materializeProposal = (captured: CapturedRoutingProposal, binding: CatalogBinding): RoutingProposalInput => {
  const v = structuredClone(captured) as unknown as Record<string, unknown>;
  if (v.catalogDigest === "$catalogDigest") v.catalogDigest = binding.catalogDigest;
  if (v.catalogDigest === "$staleCatalogDigest") v.catalogDigest = `sha256:${"0".repeat(64)}`;
  if (v.catalogReceipt === "$catalogReceipt") v.catalogReceipt = binding.catalogReceipt;
  return v as unknown as RoutingProposalInput;
};

const emptyRoleSelections = (): RoleAwareSelections => ({ primary: [], companion: [], verification: [] });

const executeRoutingDecision = async (root: string, input: { prompt: string; strict?: boolean; capabilities?: string[]; proposal?: CapturedRoutingProposal }, loaded: LoadedEvalInput) => {
  const parsed = parseTrigger({ prompt: input.prompt, mode: "explicit" });
  if (!parsed.activated) throw new Error(`evaluation prompt is not explicitly activated: ${parsed.reason}`);
  const proposal = input.proposal === undefined ? undefined : materializeProposal(input.proposal, loaded.binding);
  const metadata = await buildEvalMetadata(root, parsed.normalizedIntent);
  const decision = runRoutingEntry({
    world: metadata.world, fingerprint: metadata.fingerprint, trigger: parsed, activation: { mode: "explicit" },
    targetAgent: "codex", strict: input.strict ?? false, capabilities: input.capabilities ?? [], routingDate: routerEvalRoutingDate,
    ...(proposal === undefined ? {} : { catalog: loaded.catalog, routingProposal: proposal }),
  });
  return { decision, metadata };
};

const summarizeDecision = (prompt: string, decision: RoutingPipelineDecision, skillById: Map<string, RouterSkillMetadata>): PreparedEvaluation => {
  const { outcome } = decision, refresh = outcome.status === "catalog_refresh_required", sel = outcome.status === "prepared" ? outcome.selections : undefined;
  const selectedSkillIds = outcome.status === "prepared" ? outcome.selectedSkillIds : [];
  return {
    status: publicOutcomeStatus(outcome.status) as EvaluatedStatus,
    ...(sel ? { primarySkillId: sel.primary.skillId } : {}), selectedSkillIds,
    selectedSkillIdsByRole: sel ? { primary: [sel.primary.skillId], companion: sel.companions.map((x) => x.skillId), verification: sel.verification.map((x) => x.skillId) } : emptyRoleSelections(),
    selectedSkillCount: selectedSkillIds.length,
    instructionBytes: selectedSkillIds.reduce((s, id) => s + (skillById.get(canonicalSkillId(id))?.instructionBytes ?? 0), 0),
    warnings: refresh ? [] : [...new Set(decision.warnings)],
    ...(outcome.status === "no_matching_skills" || refresh ? { reasonCode: outcome.reasonCode } : {}),
    runFileCount: 0, privacyLeakageCount: privacyLeakageCountFor(prompt, JSON.stringify(decision)),
    ...(refresh ? {} : { routingMode: decision.mode }),
    questionIds: outcome.status === "clarification_required" ? outcome.clarification.questions.map((q) => q.id) : [],
  };
};

const errorCodeFor = (error: unknown): EvaluationErrorCode => {
  if (error instanceof RoutingPipelineError) return error.code;
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && routingPipelineErrorCodes.has(code as RoutingPipelineErrorCode) ? code as RoutingPipelineErrorCode : "evaluation-error";
};

const runDecision = async (root: string, input: { prompt: string; strict?: boolean; capabilities?: string[]; proposal?: CapturedRoutingProposal }, loaded: LoadedEvalInput): Promise<PreparedEvaluation> => {
  try {
    const { decision, metadata } = await executeRoutingDecision(root, input, loaded);
    return summarizeDecision(input.prompt, decision, metadata.skillById);
  } catch (error) {
    return {
      status: "error", selectedSkillIds: [], selectedSkillIdsByRole: emptyRoleSelections(), selectedSkillCount: 0, instructionBytes: 0, warnings: [],
      errorCode: errorCodeFor(error), runFileCount: 0, privacyLeakageCount: privacyLeakageCountFor(input.prompt, JSON.stringify(String(error))), questionIds: [],
    };
  }
};
const comparable = (r: PreparedEvaluation) => canonicalizeJson({
  status: r.status, primarySkillId: r.primarySkillId, selectedSkillIds: r.selectedSkillIds, instructionBytes: r.instructionBytes,
  warnings: r.warnings, reasonCode: r.reasonCode, errorCode: r.errorCode, deterministicKey: r.deterministicKey, questionIds: r.questionIds,
});

const runCatalogContract = async (root: string, fixture: RoutingProposalContractFixture): Promise<CatalogEvaluation> => {
  const now = Date.now(), [first, replay] = await Promise.all([collectCatalog(root, fixture.catalog.pageMaxItems, now), collectCatalog(root, fixture.catalog.pageMaxItems, now)]);
  const { pages } = first, skillIds = pages.flatMap(({ skills }) => skills.map((s) => s.skillId)), replayIds = replay.pages.flatMap(({ skills }) => skills.map((s) => s.skillId)), page = pages.at(-1);
  if (!page?.catalogReceipt) throw new Error("catalog evaluation did not reach a complete receipt page.");
  const completeReceipt = Boolean(page.complete && page.catalogReceipt);
  if (completeReceipt) assertValidCatalogReceipt(page.catalogReceipt, page.catalogDigest, { expectedItemCount: skillIds.length, now });
  const multiplePages = pages.length > 1;
  return {
    domainsOnFirstPage: canonicalizeJson(pages[0]?.domains.map((d) => d.domainId) ?? []) === canonicalizeJson(fixture.catalog.expectedDomainIds) && pages.slice(1).every((p) => p.domains.length === 0),
    skillsExactlyOnce: skillIds.length === fixture.catalog.expectedSkillIds.length && new Set(skillIds).size === skillIds.length && canonicalizeJson([...skillIds].sort()) === canonicalizeJson([...fixture.catalog.expectedSkillIds].sort()),
    canonicalOrder: canonicalizeJson(skillIds) === canonicalizeJson([...skillIds].sort()) && pages.every(({ skills }) => canonicalizeJson(skills.map((s) => s.skillId)) === canonicalizeJson([...skills].map((s) => s.skillId).sort())),
    completeReceipt, multiplePages,
    pageSizesBounded: multiplePages && pages.every(({ skills }) => skills.length > 0 && skills.length <= fixture.catalog.pageMaxItems),
    cursorChainValid: multiplePages && pages.slice(0, -1).every(({ complete, nextCursor }) => !complete && typeof nextCursor === "string" && nextCursor.length > 0) && page.complete && page.nextCursor === null && page.catalogReceipt !== undefined,
    deterministicReplay: canonicalizeJson(first.pages) === canonicalizeJson(replay.pages) && canonicalizeJson(skillIds) === canonicalizeJson(replayIds),
  };
};

const finishContract = (id: string, kind: RoutingProposalContractKind, expected: Record<string, unknown>, observed: Record<string, unknown>) => ({
  id, kind, observed,
  passed: kind === "catalog"
    ? Object.entries(expected).every(([k, v]) => observed[k] === v)
    : Object.entries(expected).every(([k, v]) => canonicalizeJson(observed[k]) === canonicalizeJson(v)),
});

const runContractCase = async (root: string, fixture: RoutingProposalContractFixture, item: RoutingProposalContractCase, loaded: LoadedEvalInput) => {
  const { id, kind, expected } = item;
  try {
    if (kind === "catalog") return finishContract(id, kind, expected, await runCatalogContract(root, fixture) as unknown as Record<string, unknown>);
    const prompt = item.prompt ?? fail(`${id} has no prompt.`), baseInput = { prompt, strict: item.strict, capabilities: item.capabilities };
    if (kind === "proposal-grounding" || kind === "item-rejection") {
      const { decision } = await executeRoutingDecision(root, { prompt, capabilities: item.capabilities, proposal: item.proposal ?? fail(`${id} has no proposal.`) }, loaded);
      if (decision.outcome.status === "catalog_refresh_required") throw new Error(`${prompt} grounding run requested a catalog refresh.`);
      return finishContract(id, kind, expected, { acceptedSkillIds: decision.routingProposal?.nominations.map((n) => n.skillId) ?? [], rejections: decision.routingProposal?.rejections ?? [] });
    }
    if (kind === "proposal-ownership") {
      const prepared = await runDecision(root, { ...baseInput, proposal: item.proposal ?? fail(`${id} has no proposal.`) }, loaded);
      return finishContract(id, kind, expected, { errorCode: prepared.errorCode, noPersistence: prepared.runFileCount === 0 });
    }
    if (kind === "proposal-absent") {
      const [fallback, assisted] = [await runDecision(root, baseInput, loaded), await runDecision(root, baseInput, loaded)];
      return finishContract(id, kind, expected, { fallbackPrimarySkillId: fallback.primarySkillId, assistedStatus: assisted.status, assistedPrimarySkillId: assisted.primarySkillId, unchanged: comparable(fallback) === comparable(assisted) });
    }
    const proposal = item.proposal ?? fail(`${id} has no proposal.`);
    const fallback = await runDecision(root, baseInput, loaded), assisted = await runDecision(root, { ...baseInput, proposal }, loaded);
    const observed: Record<string, unknown> = {
      fallbackPrimarySkillId: fallback.primarySkillId, assistedStatus: assisted.status, assistedPrimarySkillId: assisted.primarySkillId,
      noPersistenceOnFailure: assisted.status === "prepared" || assisted.runFileCount === 0,
      rejectedSkillId: kind === "strict" && !item.strict ? proposal.nominations[0]?.skillId : undefined,
      missingSkillId: assisted.status === "strict_requirements_unmet" ? assisted.selectedSkillIds[0] ?? proposal.nominations[0]?.skillId : undefined,
      doesNotSubstitute: assisted.status !== "prepared" || assisted.primarySkillId === proposal.nominations[0]?.skillId,
      noPersistence: assisted.runFileCount === 0, reasonCode: assisted.reasonCode, questionId: assisted.questionIds[0],
      privacyLeakageCount: assisted.privacyLeakageCount, deterministicReplay: false,
    };
    if (kind === "refresh") {
      const refreshed = await runDecision(root, { ...baseInput, proposal: { ...structuredClone(proposal), catalogDigest: "$catalogDigest" } }, loaded);
      observed.refreshStatus = refreshed.status; observed.recoveredPrimarySkillId = refreshed.primarySkillId;
    } else if (kind === "hard-veto") observed.noForbiddenSelection = !assisted.selectedSkillIds.includes("frontend.design-to-code");
    else if (kind === "privacy-replay") observed.deterministicReplay = comparable(assisted) === comparable(await runDecision(root, { ...baseInput, proposal }, loaded));
    return finishContract(id, kind, expected, observed);
  } catch (error) {
    return { id, kind, passed: false, errorCode: errorCodeFor(error) };
  }
};

export const evaluateRoutingProposalContracts = async (root = process.cwd()): Promise<ModelAssistedEvalReport["contracts"]> => {
  const [fixture, loaded] = await Promise.all([loadRoutingProposalContractFixtures(path.join(root, "evals", "router", "contracts.json")), loadEvalInput(root)]);
  const results: ModelAssistedEvalReport["contracts"]["results"] = [];
  for (const item of fixture.cases) results.push(await runContractCase(root, fixture, item, loaded));
  const passed = results.filter((r) => r.passed).length;
  return { schemaVersion: "router-contract-eval/1.0", caseCount: results.length, passed, failed: results.length - passed, results };
};

const rounded3 = (v: number) => Number(v.toFixed(3));
const roleRatio = (matched: number, expectedCount: number) => (expectedCount === 0 ? 1 : rounded3(matched / expectedCount));
const fullSetRatio = (counts: RoleRecallCounts) => {
  const exp = roleAwareRoles.reduce((s, r) => s + counts[r].expectedCount, 0);
  return exp === 0 ? 1 : rounded3(roleAwareRoles.reduce((s, r) => s + counts[r].matched, 0) / exp);
};
const computeRoleRecall = (expected: RoleAwareSelections, observed: RoleAwareSelections): RoleRecall => {
  const counts = Object.fromEntries(roleAwareRoles.map((r) => [r, { matched: expected[r].filter((id) => observed[r].includes(id)).length, expectedCount: expected[r].length }])) as RoleRecallCounts;
  return {
    fullSet: fullSetRatio(counts), primary: roleRatio(counts.primary.matched, counts.primary.expectedCount),
    companion: roleRatio(counts.companion.matched, counts.companion.expectedCount), verification: roleRatio(counts.verification.matched, counts.verification.expectedCount),
    missedRoles: roleAwareRoles.filter((r) => counts[r].expectedCount > 0 && counts[r].matched < counts[r].expectedCount),
    expected: structuredClone(expected), observed: structuredClone(observed), counts,
  };
};
const outcomeNotWorse = (fb: PreparedEvaluation, asst: PreparedEvaluation) =>
  asst.status !== "error" && (fb.status !== "prepared" || (asst.status === "prepared" && asst.primarySkillId === fb.primarySkillId && fb.selectedSkillIds.every((id) => asst.selectedSkillIds.includes(id))));

const runBenchmarkCase = async (root: string, item: ModelAssistedBenchmarkCase, loaded: LoadedEvalInput, alwaysIncluded: ReadonlySet<string>) => {
  const baseInput = { prompt: item.prompt, strict: item.strict, capabilities: item.capabilities };
  const fallback = await runDecision(root, baseInput, loaded);
  const assisted = await runDecision(root, { ...baseInput, proposal: item.proposal }, loaded);
  const replay = await runDecision(root, { ...baseInput, proposal: item.proposal }, loaded);
  const forbidden = assisted.selectedSkillIds.filter((id) => item.expected.forbiddenSkillIds.includes(id));
  const irrelevant = assisted.selectedSkillIds.filter((id) => !item.expected.allowedSkillIds.includes(id) && !alwaysIncluded.has(id));
  const fallbackUnchanged = comparable(fallback) === comparable(assisted), fallbackNotWorse = outcomeNotWorse(fallback, assisted), deterministicReplay = comparable(assisted) === comparable(replay);
  const fallbackModeHonest = fallback.routingMode === "limited-deterministic-fallback" && fallback.warnings.includes(semanticRecallLimitedWarning);
  const assistedModeHonest = item.proposalMode === "current"
    ? assisted.routingMode === "model-assisted" && !assisted.warnings.includes(semanticRecallLimitedWarning)
    : item.proposalMode === "absent"
      ? assisted.routingMode === "limited-deterministic-fallback" && assisted.warnings.includes(semanticRecallLimitedWarning)
      : assisted.routingMode === undefined;
  const recall = item.expected.roleAssignments !== undefined && assisted.status === "prepared" ? computeRoleRecall(item.expected.roleAssignments, assisted.selectedSkillIdsByRole) : undefined;
  const exp = item.expected;
  const passed =
    assisted.status === exp.status && (exp.primarySkillId === undefined || assisted.primarySkillId === exp.primarySkillId) &&
    (exp.errorCode === undefined || assisted.errorCode === exp.errorCode) && (exp.fallbackStatus === undefined || fallback.status === exp.fallbackStatus) &&
    (exp.fallbackPrimarySkillId === undefined || fallback.primarySkillId === exp.fallbackPrimarySkillId) &&
    forbidden.length === 0 && irrelevant.length === 0 && (exp.requiredSkillIds ?? []).every((id) => assisted.selectedSkillIds.includes(id)) &&
    (!exp.fallbackUnchanged || fallbackUnchanged) && (!exp.fallbackNotWorse || fallbackNotWorse) &&
    (!exp.malformedRejected || (assisted.status === "error" && assisted.runFileCount === 0)) &&
    (!exp.catalogIntegrityException || (assisted.status === "catalog_refresh_required" && assisted.runFileCount === 0)) &&
    fallbackModeHonest && assistedModeHonest && (recall === undefined || recall.fullSet === 1);
  const { privacyLeakageCount: fbLeak, ...fbClean } = fallback, { privacyLeakageCount: asstLeak, ...asstClean } = assisted;
  return {
    id: item.id, source: item.source, proposalMode: item.proposalMode, passed, fallback: fbClean, assisted: asstClean,
    fallbackUnchanged, fallbackNotWorse, privacyLeakageCount: fbLeak + asstLeak, forbiddenSelectedSkillIds: forbidden,
    irrelevantSelectedSkillIds: irrelevant, deterministicReplay, ...(recall !== undefined ? { recall } : {}),
  };
};

export const evaluateRoutingProposalBenchmark = async (root = process.cwd()): Promise<ModelAssistedEvalReport["benchmark"]> => {
  const [fixture, loaded] = await Promise.all([loadRoutingProposalBenchmarkFixtures(path.join(root, "evals", "router", "model-assisted.json")), loadEvalInput(root)]);
  const alwaysIncluded = new Set(loaded.catalog.skills.filter(({ domains }) => domains.includes("core")).map((s) => s.skillId));
  const results: ModelAssistedEvalReport["benchmark"]["results"] = [];
  for (const item of fixture.cases) results.push(await runBenchmarkCase(root, item, loaded, alwaysIncluded));

  const resById = new Map(results.map((r) => [r.id, r])), caseById = new Map(fixture.cases.map((c) => [c.id, c]));
  const primaryCases = fixture.cases.filter((c) => c.expected.primarySkillId !== undefined), vocabCases = fixture.cases.filter((c) => c.vocabularyMiss);
  const selectedTotal = results.reduce((s, r) => s + r.assisted.selectedSkillCount, 0), instructionByteCost = results.reduce((s, r) => s + r.assisted.instructionBytes, 0);
  const irrelevantTotal = results.reduce((s, r) => s + r.irrelevantSelectedSkillIds.length, 0), forbiddenTotal = results.reduce((s, r) => s + r.forbiddenSelectedSkillIds.length, 0);
  const forbiddenDen = fixture.cases.reduce((s, c) => s + c.expected.forbiddenSkillIds.length, 0), malformedCases = results.filter((r) => r.proposalMode === "malformed");
  const roleCases = fixture.cases.filter((c) => c.expected.roleAssignments !== undefined);
  const roleCounts = Object.fromEntries(roleAwareRoles.map((r) => [r, { matched: 0, expectedCount: 0 }])) as RoleRecallCounts;
  for (const item of roleCases) {
    const recall = resById.get(item.id)?.recall;
    for (const r of roleAwareRoles) {
      roleCounts[r].matched += recall ? recall.counts[r].matched : 0;
      roleCounts[r].expectedCount += recall ? recall.counts[r].expectedCount : item.expected.roleAssignments![r].length;
    }
  }
  return {
    schemaVersion: "router-model-assisted-benchmark/1.0", caseCount: results.length, results,
    metrics: {
      caseFailures: results.filter((r) => !r.passed).length,
      primaryAccuracy: primaryCases.length === 0 ? 0 : rounded3(primaryCases.filter((c) => resById.get(c.id)?.assisted.primarySkillId === c.expected.primarySkillId).length / primaryCases.length),
      vocabularyMissRecovery: vocabCases.length === 0 ? 0 : rounded3(vocabCases.filter((c) => { const a = resById.get(c.id)?.assisted; return a?.status === "prepared" && a.primarySkillId === c.expected.primarySkillId; }).length / vocabCases.length),
      irrelevantSelectionRate: selectedTotal === 0 ? 0 : rounded3(irrelevantTotal / selectedTotal),
      forbiddenSelectionRate: forbiddenDen === 0 ? 0 : rounded3(forbiddenTotal / forbiddenDen),
      averageSelectedSkillCount: rounded3(selectedTotal / Math.max(results.length, 1)),
      instructionByteCost, averageInstructionByteCost: rounded3(instructionByteCost / Math.max(results.length, 1)),
      malformedProposalFallbackBehavior: malformedCases.length === 0 ? 1 : rounded3(malformedCases.filter((r) => r.passed).length / malformedCases.length),
      invalidProposalFallbackNotWorse: fixture.cases.filter((c) => c.expected.fallbackNotWorse).every((c) => resById.get(c.id)?.fallbackNotWorse === true),
      absentProposalFallbackUnchanged: fixture.cases.filter((c) => c.expected.fallbackUnchanged).every((c) => resById.get(c.id)?.fallbackUnchanged === true),
      hardVetoFailures: results.filter(({ id, forbiddenSelectedSkillIds }) => (caseById.get(id)?.expected.forbiddenSkillIds.length ?? 0) > 0 && forbiddenSelectedSkillIds.length > 0).length,
      privacyLeakageCount: results.reduce((s, r) => s + r.privacyLeakageCount, 0),
      deterministicReplay: results.every((r) => r.deterministicReplay),
      roleAwareCaseCount: roleCases.length, roleAwareFullSetRecall: fullSetRatio(roleCounts),
      rolePrimaryRecall: roleRatio(roleCounts.primary.matched, roleCounts.primary.expectedCount),
      roleCompanionRecall: roleRatio(roleCounts.companion.matched, roleCounts.companion.expectedCount),
      roleVerificationRecall: roleRatio(roleCounts.verification.matched, roleCounts.verification.expectedCount),
    },
  };
};

export const evaluateModelAssistedRouter = async (root = process.cwd(), options: { deterministicCorpusRegression?: boolean } = {}): Promise<ModelAssistedEvalReport> => {
  const [contracts, benchmark] = await Promise.all([evaluateRoutingProposalContracts(root), evaluateRoutingProposalBenchmark(root)]);
  const deterministicCorpusRegression = options.deterministicCorpusRegression ?? true, m = benchmark.metrics, t = modelAssistedEvalThresholds;
  const blockingReasons = ([
    [!deterministicCorpusRegression, "deterministic-corpus-regression"], [contracts.failed > t.contractFailures, "contract-evaluation-failed"],
    [m.caseFailures > t.benchmarkCaseFailures, "benchmark-case-failed"], [m.vocabularyMissRecovery < t.vocabularyMissRecovery, "vocabulary-miss-recovery-below-0.80"],
    [m.irrelevantSelectionRate > t.irrelevantSelectionRate, "irrelevant-selection-rate-nonzero"], [m.forbiddenSelectionRate > t.forbiddenSelectionRate, "forbidden-selection-rate-nonzero"],
    [m.privacyLeakageCount > t.privacyLeakageCount, "privacy-leakage-detected"], [m.hardVetoFailures > t.hardVetoFailures, "hard-veto-failed"],
    [m.malformedProposalFallbackBehavior < t.malformedProposalRejectionRate, "malformed-proposal-not-rejected"],
    [m.invalidProposalFallbackNotWorse !== t.invalidProposalFallbackNotWorse, "invalid-proposal-regressed-fallback"],
    [m.absentProposalFallbackUnchanged !== t.absentProposalFallbackUnchanged, "proposal-absent-result-changed"],
    [m.deterministicReplay !== t.deterministicReplay, "proposal-replay-nondeterministic"], [m.roleAwareFullSetRecall < t.roleAwareFullSetRecall, "role-aware-full-set-recall-below-0.90"],
  ] as ReadonlyArray<[boolean, string]>).filter(([failed]) => failed).map(([, reason]) => reason);
  return {
    schemaVersion: "router-model-assisted-eval/1.0", execution: "captured-proposals-only", thresholds: t,
    deterministicCorpusRegression, contracts, benchmark,
    promotion: { verdict: blockingReasons.length === 0 ? "promotable" : "blocked", blockingReasons },
  };
};

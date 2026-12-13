import { readFile } from "node:fs/promises";
import { loadLocalRegistry } from "../registry/index.ts";
import { recommendSkills } from "../recommender/index.ts";
import { scanProject } from "../scanner/index.ts";
import { defaultFrontendEvalSuitePath, defaultRegistryRoot } from "../paths.ts";
import type { Recommendation } from "../types.ts";
import { FRONTEND_COMPARISON_BASELINES, sameEvalIdentityValue } from "./identity.ts";

export type GraderType =
  | "code" | "test" | "schema" | "screenshot" | "browser" | "axe" | "lighthouse"
  | "static-analysis" | "runtime" | "human" | "pairwise" | "llm-judge" | "llm_judge" | "benchmark";
export type FrontendGraderType = GraderType;
export type FrontendEvalLocale = "en" | "ru" | "all";
export type FrontendTaskRunParameters = Record<string, unknown>;
export type FrontendTaskEvidenceStatus = "passed" | "failed" | "not-assessed";
export type FrontendRoutingEvalFailureReason = "unexpected-frontend-skill" | "missing-top-skill" | "wrong-top-skill" | "missing-acceptable-alternates";
export type FrontendRoutingExpected = { expectedSkill?: string; acceptableAlternates?: string[]; shouldNotTrigger?: boolean; triageOnly?: boolean; falsePositiveSeverity?: "low" | "medium" | "high" };
export type FrontendTaskAssertion = string | { text: string; graderType: FrontendGraderType; requiredArtifacts?: string[] };
export type FrontendTaskRunIdentity = { model: string; parameters: FrontendTaskRunParameters; fixture: string; prompt: string; context: unknown; capabilities: string[]; timeoutMs: number; assertions: string[]; repetition: number };
export type FrontendTriggerPrompt = { id: string; kind: "should-trigger" | "should-not-trigger" | "ambiguous"; expectedSkill?: string; routingExpected?: FrontendRoutingExpected; text: string };
export type FrontendEvalSuite = {
  schemaVersion: "1.0"; name: string; targetCounts: { triggerPrompts: number; taskEvals: number }; triggerPrompts: FrontendTriggerPrompt[];
  taskBands: Array<{ id: string; targetCount: number; seedTasks: Array<{ id: string; prompt: string; assertions: FrontendTaskAssertion[] }> }>;
  artifactContract?: { screenshots?: string[]; requiredMetadata?: string[]; optionalArtifacts?: string[] };
  scoring: { utilityWeights: Record<string, number>; promotionGates: Record<string, number | string> };
  skillSlices?: Array<{ id: string; skillId: string; taskIds: string[]; triggerPromptIds?: string[] }>;
};
export type FrontendTaskEvidence = {
  schemaVersion: "1.0"; suiteName: string; baselines?: string[]; repetitions?: number; skillSlice?: string;
  runs: Array<{
    runId: string; taskId: string; baseline?: string; repetition?: number; skillId: string; skillVersion: string; skillChecksum: string;
    model: string; fixture: string; parameters?: FrontendTaskRunParameters; prompt?: string; context?: unknown; capabilities?: string[]; timeoutMs?: number;
    command: string; durationMs: number; exitCode?: number | null; signal?: string | null; operationalEvidence?: "complete" | "incomplete";
    completionClaimed?: boolean; repairIterations?: number; expectedArtifacts?: string[];
    artifacts: Array<{ name: string; path: string }>; assertions: Array<{ text: string; status: FrontendTaskEvidenceStatus }>;
    verification?: { outcome: "verified" | "implemented-unverified" | "failed" | "blocked"; hardGatesPassed: boolean; criticalFindings: number };
  }>;
};
export type FrontendVarianceSummary = {
  repetitions: number; issues: string[]; promotionReady: boolean;
  groups: Array<{
    baseline: string; model: string; runs: number; passRate: number; worstRunPassRate: number; passRateStdDev: number;
    failedAssertions: number; falseCompletionClaims: number; responsiveFailures: number; accessibilityFailures: number;
    repairIterations: number; verificationSuccessRate: number; unverifiedOutcomes: number; hardGateFailures: number; operationalEvidenceIncomplete: number;
  }>;
  comparisons: Array<{
    candidate: string; baseline: string; passRateDelta: number; worstRunDelta: number; varianceDelta: number;
    responsiveFailureDelta: number; accessibilityFailureDelta: number; verificationSuccessDelta: number; repairIterationsDelta: number;
    improvementOverBaseline: boolean; noRegressionAgainstBaseline: boolean;
  }>;
};
export type FrontendTaskEvidenceReport = {
  issues: string[];
  metrics: { expectedTasks: number; recordedTasks: number; expectedRuns: number; recordedRuns: number; artifactCount: number; passedAssertions: number; failedAssertions: number; unassessedAssertions: number; promotionReady: boolean };
};
export type FrontendPairwiseReview = {
  schemaVersion: "1.0"; suiteName: string; skillSlice?: string; candidateUnderTestLabel: "A" | "B";
  comparisons: Array<{ comparisonId: string; taskId: string; labels: ["A", "B"]; winner: "A" | "B" | "tie" | "abstain"; reviewer: { kind: "human"; id: string } }>;
};
export type FrontendPairwiseReviewReport = {
  issues: string[];
  metrics: { expectedTasks: number; reviewedTasks: number; decisiveComparisons: number; candidateWins: number; candidateLosses: number; ties: number; abstains: number; candidatePreferenceShare: number; promotionReady: boolean };
};
export type FrontendEvalSummary = {
  name: string; locale: FrontendEvalLocale;
  triggerPrompts: { total: number; shouldTrigger: number; shouldNotTrigger: number; ambiguous: number; target: number; suiteTarget: number };
  taskEvals: { seedTasks: number; target: number; bands: string[] }; utilityWeightTotal: number; promotionGates: string[];
};
export type FrontendRoutingEvalFailure = { id: string; expected: string; actual: string | null; reason: FrontendRoutingEvalFailureReason; topRecommendations: Recommendation[] };
export type FrontendRoutingEvalMetrics = { total: number; evaluated: number; skipped: number; passed: number; failed: number; overallPassRate: number; expectedSkillRecall: number; shouldNotTriggerSpecificity: number };
export type FrontendRoutingEvalReport = { projectRoot: string; targetAgent: string; locale: FrontendEvalLocale; selectedPrompts: number; suitePrompts: number; metrics: FrontendRoutingEvalMetrics; failures: FrontendRoutingEvalFailure[] };
export type RunFrontendRoutingEvalOptions = { projectRoot: string; targetAgent?: string; registryRoot?: string; locale?: FrontendEvalLocale };

type EvidenceRun = FrontendTaskEvidence["runs"][number];
type SeedTask = FrontendEvalSuite["taskBands"][number]["seedTasks"][number];

const round = (v: number, d = 4) => Number(v.toFixed(d));
const sum = (vs: number[]) => round(vs.reduce((a, b) => a + b, 0));
const roundedRate = (passed: number, total: number) => (total === 0 ? 1 : round(passed / total, 3));
const mean = (vs: number[]) => (vs.length === 0 ? 0 : vs.reduce((a, b) => a + b, 0) / vs.length);
const stdDev = (vs: number[]) => (vs.length < 2 ? 0 : Math.sqrt(vs.reduce((t, v) => t + (v - mean(vs)) ** 2, 0) / (vs.length - 1)));
const isNonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const isNonEmptyStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every(isNonEmptyStr);
const isNonNegInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const groupBy = <T, K>(items: T[], keyOf: (item: T) => K) => {
  const map = new Map<K, T[]>();
  for (const item of items) { const k = keyOf(item); const list = map.get(k); if (list) list.push(item); else map.set(k, [item]); }
  return map;
};
const pushChecks = (issues: string[], rules: ReadonlyArray<[boolean, string]>) => { for (const [bad, msg] of rules) if (bad) issues.push(msg); };

const graderTypes = new Set<string>(["code", "test", "schema", "screenshot", "browser", "axe", "lighthouse", "static-analysis", "runtime", "human", "llm_judge", "llm-judge", "pairwise", "benchmark"]);
const validOutcomes = new Set(["verified", "implemented-unverified", "failed", "blocked"]);
const comparisonBaselines = FRONTEND_COMPARISON_BASELINES;
const assertionText = (a: FrontendTaskAssertion) => (typeof a === "string" ? a : a.text);
const assertionArtifacts = (a: FrontendTaskAssertion) => (typeof a === "string" ? [] : a.requiredArtifacts ?? []);
const cyrillicRe = /\p{Script=Cyrillic}/u;
const latinRe = /\p{Script=Latin}/u;

const loadJson = async <T>(p: string): Promise<T> => JSON.parse(await readFile(p, "utf8")) as T;
export const loadFrontendEvalSuite = (p = defaultFrontendEvalSuitePath) => loadJson<FrontendEvalSuite>(p);
export const loadFrontendTaskEvidence = (p: string) => loadJson<FrontendTaskEvidence>(p);
export const loadFrontendPairwiseReview = (p: string) => loadJson<FrontendPairwiseReview>(p);
const findSlice = (suite: FrontendEvalSuite, id?: string) => (id ? suite.skillSlices?.find((s) => s.id === id || s.skillId === id) : undefined);

export const validateFrontendEvalSuite = (suite: FrontendEvalSuite) => {
  const issues: string[] = [];
  const prompts = suite.triggerPrompts ?? [];
  const promptIds = new Set<string>();
  pushChecks(issues, [[suite.schemaVersion !== "1.0", "schemaVersion must be 1.0"], [!suite.name?.trim(), "name is required"]]);

  for (const p of prompts) {
    const r = p.routingExpected;
    pushChecks(issues, [
      [!p.id?.trim(), "trigger prompt id is required"],
      [promptIds.has(p.id), `duplicate trigger prompt id: ${p.id}`],
      [!p.text?.trim(), `trigger prompt ${p.id} text is required`],
      [!["should-trigger", "should-not-trigger", "ambiguous"].includes(p.kind), `trigger prompt ${p.id} has invalid kind`],
      ...(r === undefined ? [] : [
        [r.expectedSkill !== undefined && !r.expectedSkill.trim(), `trigger prompt ${p.id} routingExpected.expectedSkill is required when present`],
        [r.acceptableAlternates !== undefined && !isNonEmptyStrArr(r.acceptableAlternates), `trigger prompt ${p.id} routingExpected.acceptableAlternates must be non-empty strings`],
        [r.shouldNotTrigger !== undefined && typeof r.shouldNotTrigger !== "boolean", `trigger prompt ${p.id} routingExpected.shouldNotTrigger must be boolean`],
        [r.triageOnly !== undefined && typeof r.triageOnly !== "boolean", `trigger prompt ${p.id} routingExpected.triageOnly must be boolean`],
        [r.triageOnly === true && (!Array.isArray(r.acceptableAlternates) || r.acceptableAlternates.length === 0), `trigger prompt ${p.id} routingExpected.acceptableAlternates is required for triageOnly`],
        [r.falsePositiveSeverity !== undefined && !["low", "medium", "high"].includes(r.falsePositiveSeverity), `trigger prompt ${p.id} routingExpected.falsePositiveSeverity is invalid`],
      ] as Array<[boolean, string]>),
    ]);
    promptIds.add(p.id);
  }
  if (suite.targetCounts?.triggerPrompts !== prompts.length) issues.push(`targetCounts.triggerPrompts must equal seeded prompts (${prompts.length}).`);

  const taskIds = new Set<string>();
  const bands = suite.taskBands ?? [];
  for (const band of bands) {
    const seedTasks = band.seedTasks ?? [];
    pushChecks(issues, [
      [!band.id?.trim(), "task band id is required"],
      [!Number.isInteger(band.targetCount) || band.targetCount <= 0, `task band ${band.id} targetCount must be positive`],
      [band.targetCount !== seedTasks.length, `task band ${band.id} targetCount must equal seeded tasks (${seedTasks.length}).`],
    ]);
    for (const task of seedTasks) {
      pushChecks(issues, [
        [!task.id?.trim(), `task id is required in band ${band.id}`],
        [taskIds.has(task.id), `duplicate task id: ${task.id}`],
        [!task.prompt?.trim(), `task ${task.id} prompt is required`],
        [!Array.isArray(task.assertions) || task.assertions.length === 0, `task ${task.id} must include assertions`],
      ]);
      taskIds.add(task.id);
      for (const [i, a] of task.assertions.entries()) {
        if (typeof a === "string") { if (!a.trim()) issues.push(`task ${task.id} assertion ${i} text is required`); continue; }
        if (!a || typeof a !== "object" || Array.isArray(a)) { issues.push(`task ${task.id} assertion ${i} must be a string or object`); continue; }
        pushChecks(issues, [
          [!a.text?.trim(), `task ${task.id} assertion ${i} text is required`],
          [typeof a.graderType !== "string" || !graderTypes.has(a.graderType), `task ${task.id} assertion ${i} graderType is invalid`],
          [a.requiredArtifacts !== undefined && !isNonEmptyStrArr(a.requiredArtifacts), `task ${task.id} assertion ${i} requiredArtifacts must be non-empty strings`],
        ]);
      }
    }
  }
  const seededTasks = bands.reduce((n, b) => n + (b.seedTasks ?? []).length, 0);
  if (suite.targetCounts?.taskEvals !== seededTasks) issues.push(`targetCounts.taskEvals must equal seeded tasks (${seededTasks}).`);

  if (suite.skillSlices !== undefined) {
    const sliceIds = new Set<string>();
    for (const s of suite.skillSlices) {
      pushChecks(issues, [
        [!s.id?.trim(), "skill slice id is required"],
        [sliceIds.has(s.id), `duplicate skill slice id: ${s.id}`],
        [!s.skillId?.trim(), `skill slice ${s.id} skillId is required`],
      ]);
      sliceIds.add(s.id);
      if (!Array.isArray(s.taskIds) || s.taskIds.length === 0) issues.push(`skill slice ${s.id} taskIds must be non-empty`);
      else for (const tid of s.taskIds) if (!taskIds.has(tid)) issues.push(`skill slice ${s.id} references unknown task: ${tid}`);
      for (const pid of s.triggerPromptIds ?? []) if (!promptIds.has(pid)) issues.push(`skill slice ${s.id} references unknown trigger prompt: ${pid}`);
    }
  }
  if (suite.artifactContract !== undefined) {
    for (const k of ["screenshots", "requiredMetadata", "optionalArtifacts"] as const) {
      if (suite.artifactContract[k] !== undefined && !isNonEmptyStrArr(suite.artifactContract[k])) issues.push(`artifactContract.${k} must be non-empty strings when present`);
    }
  }
  const weightTotal = sum(Object.values(suite.scoring?.utilityWeights ?? {}));
  if (Math.abs(weightTotal - 1) > 0.001) issues.push(`utilityWeights must sum to 1.00, received ${weightTotal.toFixed(2)}`);
  for (const gate of ["minimumTriggerRecall", "minimumTriggerPrecision", "minimumNoSkillDelta", "minimumOldSkillDelta", "maximumCategoryRegression", "minimumBlindPreferenceShare", "minimumRepetitions", "maximumPassRateStdDev"]) {
    const v = suite.scoring?.promotionGates?.[gate];
    if (v !== undefined && (typeof v !== "number" || !Number.isFinite(v))) issues.push(`promotionGates.${gate} must be a finite number when present`);
  }
  return issues;
};

const identityFields: ReadonlyArray<[keyof FrontendTaskRunIdentity, string]> = [
  ["model", "model snapshot"], ["parameters", "parameters"], ["fixture", "fixture"], ["prompt", "prompt"],
  ["context", "context"], ["capabilities", "capabilities"], ["timeoutMs", "timeout"], ["assertions", "assertions"], ["repetition", "declared repetition"],
];

const validateThreeArmRun = (
  run: EvidenceRun, task: SeedTask, expectedReps: number,
  assertionByText: Map<string, FrontendTaskEvidenceStatus>, identities: Map<string, FrontendTaskRunIdentity>, issues: string[],
) => {
  const lbl = `task evidence ${run.taskId}${run.baseline ? `::${run.baseline}` : ""}`;
  const expectedTexts = task.assertions.map(assertionText);
  for (const t of assertionByText.keys()) if (!expectedTexts.includes(t)) issues.push(`${lbl} has unexpected assertion: ${t}`);
  const isCandidate = run.baseline === "current-skill", v = run.verification;
  pushChecks(issues, [
    [!run.parameters || typeof run.parameters !== "object" || Array.isArray(run.parameters), `${lbl} parameters are required for matched three-arm comparisons`],
    [!isNonEmptyStr(run.prompt), `${lbl} prompt is required for matched three-arm comparisons`],
    [isNonEmptyStr(run.prompt) && run.prompt !== task.prompt, `${lbl} prompt must match the suite task prompt`],
    [run.context === undefined, `${lbl} context is required for matched three-arm comparisons`],
    [!isNonEmptyStrArr(run.capabilities), `${lbl} capabilities are required for matched three-arm comparisons`],
    [!isNonNegInt(run.timeoutMs), `${lbl} timeoutMs must be a non-negative integer for matched three-arm comparisons`],
    [!Number.isInteger(run.repetition) || (run.repetition ?? 0) < 1 || (run.repetition ?? 0) > expectedReps, `${lbl} declared repetition must be from 1 to ${expectedReps}`],
    [run.operationalEvidence !== "complete", `${lbl} operational evidence is incomplete`],
    [run.operationalEvidence === "complete" && (!Array.isArray(run.artifacts) || run.artifacts.length === 0), `${lbl} operational evidence requires at least one artifact`],
    [run.exitCode !== 0, `${lbl} operational evidence requires exitCode 0`],
    [run.signal !== undefined && run.signal !== null, `${lbl} operational evidence cannot contain a termination signal`],
    [typeof run.completionClaimed !== "boolean", `${lbl} completionClaimed is required for matched three-arm comparisons`],
    [typeof run.completionClaimed === "boolean" && isCandidate && !run.completionClaimed, `${lbl} completionClaimed must be true for matched three-arm comparisons`],
    [!isNonNegInt(run.repairIterations), `${lbl} repairIterations must be a non-negative integer`],
    ...(!v ? [[true, `${lbl} verification outcome is required for matched three-arm comparisons`] as [boolean, string]] : [
      [!validOutcomes.has(v.outcome), `${lbl} verification outcome is invalid`],
      [typeof v.hardGatesPassed !== "boolean", `${lbl} verification hardGatesPassed must be boolean`],
      [!isNonNegInt(v.criticalFindings), `${lbl} verification criticalFindings must be a non-negative integer`],
      [v.outcome === "implemented-unverified" || v.outcome === "blocked" || (isCandidate && v.outcome !== "verified"), `${lbl} verification outcome is not verified`],
      [v.hardGatesPassed !== true, `${lbl} verification contains hard-gate failures`],
      [v.criticalFindings > 0, `${lbl} verification contains critical findings`],
      [run.completionClaimed === true && (v.outcome !== "verified" || v.hardGatesPassed !== true || v.criticalFindings > 0 || [...assertionByText.values()].some((s) => s !== "passed")), `${lbl} makes a false completion claim`],
    ] as Array<[boolean, string]>),
  ]);
  if (run.baseline && comparisonBaselines.includes(run.baseline as typeof comparisonBaselines[number])) {
    const identity: FrontendTaskRunIdentity = {
      model: run.model, parameters: run.parameters as FrontendTaskRunParameters, fixture: run.fixture,
      prompt: run.prompt as string, context: run.context, capabilities: [...new Set(run.capabilities as string[])].sort(),
      timeoutMs: run.timeoutMs as number, assertions: [...assertionByText.keys()].sort(), repetition: run.repetition as number,
    };
    const key = `${run.taskId}::rep:${identity.repetition}`, prev = identities.get(key);
    if (!prev) identities.set(key, identity);
    else for (const [f, label] of identityFields) if (!sameEvalIdentityValue(prev[f], identity[f])) issues.push(`${lbl} must use the same ${label} across baselines`);
  }
};

export const validateFrontendTaskEvidence = (suite: FrontendEvalSuite, evidence: FrontendTaskEvidence): FrontendTaskEvidenceReport => {
  const issues: string[] = [];
  const allTasks = (suite.taskBands ?? []).flatMap((b) => b.seedTasks ?? []);
  const slice = findSlice(suite, evidence.skillSlice);
  const sliceIds = slice ? new Set(slice.taskIds) : undefined;
  const tasks = sliceIds ? allTasks.filter((t) => sliceIds.has(t.id)) : allTasks;
  const taskById = new Map(tasks.map((t) => [t.id, t]));
  const seenRunIds = new Set<string>(), seenRunKeys = new Set<string>(), recordedTaskIds = new Set<string>();
  const compMeta = new Map<string, { model: string; fixture: string }>(), compIdentities = new Map<string, FrontendTaskRunIdentity>();
  let artifactCount = 0, passedAssertions = 0, failedAssertions = 0, unassessedAssertions = 0;

  const expectedBaselines = Array.isArray(evidence.baselines) ? [...new Set(evidence.baselines)] : [];
  const expectedReps = evidence.repetitions ?? 1;
  pushChecks(issues, [
    [Boolean(evidence.skillSlice && !slice), `task evidence references unknown skill slice: ${evidence.skillSlice}`],
    [evidence.schemaVersion !== "1.0", "task evidence schemaVersion must be 1.0"],
    [evidence.suiteName !== suite.name, `task evidence suiteName must equal ${suite.name}`],
    [!Array.isArray(evidence.runs), "task evidence runs must be an array"],
    [Array.isArray(evidence.baselines) && evidence.baselines.length !== expectedBaselines.length, "task evidence baselines must not contain duplicates"],
    [expectedBaselines.some((b) => !isNonEmptyStr(b)), "task evidence baselines must be non-empty strings"],
    [!Number.isInteger(expectedReps) || expectedReps < 1, "task evidence repetitions must be a positive integer"],
  ]);
  for (const b of expectedBaselines) if (!comparisonBaselines.includes(b as typeof comparisonBaselines[number])) issues.push(`task evidence references unknown baseline: ${b}`);
  const threeArm = comparisonBaselines.every((b) => expectedBaselines.includes(b));
  const runs = Array.isArray(evidence.runs) ? evidence.runs : [];

  for (const run of runs) {
    if (!run.runId?.trim()) issues.push("task evidence runId is required");
    if (seenRunIds.has(run.runId)) issues.push(`duplicate task evidence runId: ${run.runId}`);
    seenRunIds.add(run.runId);
    const task = taskById.get(run.taskId);
    if (!task) { issues.push(`task evidence references unknown task: ${run.taskId}`); continue; }
    recordedTaskIds.add(run.taskId);
    const runKey = [run.taskId, ...(expectedBaselines.length > 0 ? [run.baseline ?? ""] : []), ...(expectedReps > 1 ? [`rep:${run.repetition ?? ""}`] : [])].join("::");
    pushChecks(issues, [
      [expectedBaselines.length > 0 && !run.baseline?.trim(), `task evidence ${run.taskId} baseline is required`],
      [Boolean(run.baseline && expectedBaselines.length > 0 && !expectedBaselines.includes(run.baseline)), `task evidence ${run.taskId} references unknown baseline: ${run.baseline}`],
      [expectedReps > 1 && (!Number.isInteger(run.repetition) || (run.repetition ?? 0) < 1 || (run.repetition ?? 0) > expectedReps), `task evidence ${run.taskId} repetition must be from 1 to ${expectedReps}`],
      [seenRunKeys.has(runKey), `duplicate task evidence run: ${runKey}`],
      [!Number.isFinite(run.durationMs) || run.durationMs <= 0, `task evidence ${run.taskId} durationMs must be positive`],
      [run.exitCode !== undefined && run.exitCode !== 0, `task evidence ${run.taskId}${run.baseline ? `::${run.baseline}` : ""} command failed with exit code ${run.exitCode}`],
      [expectedBaselines.length > 0 && run.baseline !== "without-skill" && [run.skillId, run.skillVersion, run.skillChecksum].some((v) => !v?.trim() || v === "(none)"), `task evidence ${run.taskId}::${run.baseline} requires skill id, version, and checksum`],
      [expectedBaselines.length > 0 && [run.model, run.fixture].some((v) => !v?.trim() || v === "(none)"), `task evidence ${run.taskId}::${run.baseline} requires model and fixture metadata`],
      [!Array.isArray(run.artifacts), `task evidence ${run.taskId} artifacts must be an array`],
      [!Array.isArray(run.assertions), `task evidence ${run.taskId} assertions must be an array`],
    ]);
    seenRunKeys.add(runKey);
    if (expectedBaselines.length > 1 && !threeArm) {
      const compKey = [run.taskId, ...(expectedReps > 1 ? [`rep:${run.repetition ?? ""}`] : [])].join("::");
      const meta = compMeta.get(compKey);
      if (!meta) compMeta.set(compKey, { model: run.model, fixture: run.fixture });
      else pushChecks(issues, [[meta.model !== run.model, `task evidence ${compKey} must use the same model across baselines`], [meta.fixture !== run.fixture, `task evidence ${compKey} must use the same fixture across baselines`]]);
    }
    for (const k of ["skillId", "skillVersion", "skillChecksum", "model", "fixture", "command"] as const) if (!run[k]?.trim()) issues.push(`task evidence ${run.taskId} ${k} is required`);

    const artifactNames = new Set<string>();
    for (const a of Array.isArray(run.artifacts) ? run.artifacts : []) {
      artifactCount += 1;
      if (!a?.name?.trim() || !a.path?.trim()) { issues.push(`task evidence ${run.taskId} artifacts require name and path`); continue; }
      artifactNames.add(a.name);
    }
    const assertionByText = new Map<string, FrontendTaskEvidenceStatus>();
    for (const a of Array.isArray(run.assertions) ? run.assertions : []) {
      if (!a?.text?.trim()) { issues.push(`task evidence ${run.taskId} assertion text is required`); continue; }
      if (assertionByText.has(a.text)) issues.push(`duplicate task evidence ${run.taskId} assertion: ${a.text}`);
      if (!["passed", "failed", "not-assessed"].includes(a.status)) { issues.push(`task evidence ${run.taskId} assertion ${a.text} status is invalid`); continue; }
      assertionByText.set(a.text, a.status);
    }
    for (const exp of task.assertions) {
      const text = assertionText(exp), status = assertionByText.get(text);
      if (!status) { issues.push(`task evidence ${run.taskId} is missing assertion: ${text}`); continue; }
      if (status === "passed") passedAssertions += 1; else if (status === "failed") failedAssertions += 1; else unassessedAssertions += 1;
      for (const art of assertionArtifacts(exp)) if (!artifactNames.has(art)) issues.push(`task evidence ${run.taskId} is missing required artifact ${art}`);
    }
    if (threeArm) validateThreeArmRun(run, task, expectedReps, assertionByText, compIdentities, issues);
  }

  for (const task of tasks) {
    if (expectedBaselines.length === 0) { if (!recordedTaskIds.has(task.id)) issues.push(`task evidence is missing task: ${task.id}`); continue; }
    for (const b of expectedBaselines) for (let rep = 1; rep <= expectedReps; rep += 1) {
      const key = [task.id, b, ...(expectedReps > 1 ? [`rep:${rep}`] : [])].join("::");
      if (!seenRunKeys.has(key)) issues.push(`task evidence is missing task/baseline: ${key}`);
    }
  }
  const promoRuns = threeArm ? runs.filter((r) => r.baseline === "current-skill") : runs;
  return {
    issues,
    metrics: {
      expectedTasks: tasks.length, recordedTasks: recordedTaskIds.size,
      expectedRuns: tasks.length * Math.max(expectedBaselines.length, 1) * Math.max(expectedReps, 1),
      recordedRuns: seenRunKeys.size, artifactCount, passedAssertions, failedAssertions, unassessedAssertions,
      promotionReady: issues.length === 0 && promoRuns.every((r) => Array.isArray(r.assertions) && r.assertions.every((a) => a.status === "passed")),
    },
  };
};

const assertionGrader = (suite: FrontendEvalSuite | undefined, run: EvidenceRun, text: string) => {
  const decl = suite?.taskBands.flatMap((b) => b.seedTasks).find((t) => t.id === run.taskId)?.assertions.find((a) => assertionText(a) === text);
  return (typeof decl === "string" || !decl ? "" : decl.graderType) as string;
};
const isFalseClaim = (run: EvidenceRun) => {
  const bad = run.verification?.hardGatesPassed !== true || (run.verification?.criticalFindings ?? 0) > 0 || run.assertions.some((a) => a.status !== "passed");
  return (run.verification?.outcome === "verified" && bad) || (run.completionClaimed === true && (run.verification?.outcome !== "verified" || bad));
};

export const summarizeFrontendVariance = (evidence: FrontendTaskEvidence, suite?: FrontendEvalSuite): FrontendVarianceSummary => {
  const groups = [...groupBy(evidence.runs, (r) => `${r.baseline ?? "unspecified"}::${r.model}`).entries()].map(([key, runs]) => {
    const [baseline, model] = key.split("::", 2) as [string, string];
    const passRates = [...groupBy(runs, (r) => r.repetition ?? 1).values()].map((repRuns) => {
      const assessed = repRuns.flatMap((r) => r.assertions.filter((a) => a.status !== "not-assessed"));
      return assessed.length === 0 ? 0 : assessed.filter((a) => a.status === "passed").length / assessed.length;
    });
    let failedAssertions = 0, responsiveFailures = 0, accessibilityFailures = 0, repairIterations = 0;
    for (const run of runs) {
      if (isNonNegInt(run.repairIterations)) repairIterations += run.repairIterations;
      for (const a of run.assertions) {
        if (a.status !== "failed") continue;
        failedAssertions += 1;
        const g = assertionGrader(suite, run, a.text);
        if (g === "browser" || /responsive|viewport|mobile|breakpoint|overflow|clipped|unreachable/i.test(a.text)) responsiveFailures += 1;
        if (g === "axe" || g === "accessibility" || /accessib|a11y|contrast|keyboard|focus/i.test(a.text)) accessibilityFailures += 1;
      }
    }
    return {
      baseline, model, runs: runs.length, passRate: round(mean(passRates)),
      worstRunPassRate: round(passRates.length > 0 ? Math.min(...passRates) : 0), passRateStdDev: round(stdDev(passRates)),
      failedAssertions, falseCompletionClaims: runs.filter(isFalseClaim).length, responsiveFailures, accessibilityFailures,
      repairIterations: round(repairIterations / Math.max(runs.length, 1)),
      verificationSuccessRate: roundedRate(runs.filter((r) => r.verification?.outcome === "verified").length, runs.length),
      unverifiedOutcomes: runs.filter((r) => !r.verification || r.verification.outcome === "implemented-unverified" || r.verification.outcome === "blocked").length,
      hardGateFailures: runs.filter((r) => r.verification?.hardGatesPassed === false || (r.verification?.criticalFindings ?? 0) > 0).length,
      operationalEvidenceIncomplete: runs.filter((r) => r.operationalEvidence !== "complete").length,
    };
  }).sort((a, b) => a.model.localeCompare(b.model) || a.baseline.localeCompare(b.baseline));

  const comparisons: FrontendVarianceSummary["comparisons"] = [];
  const currentGroups = groups.filter((g) => g.baseline === "current-skill");
  for (const c of currentGroups) for (const b of groups.filter((g) => g.model === c.model && g.baseline !== "current-skill")) {
    comparisons.push({
      candidate: c.baseline, baseline: b.baseline, passRateDelta: round(c.passRate - b.passRate),
      worstRunDelta: round(c.worstRunPassRate - b.worstRunPassRate), varianceDelta: round(c.passRateStdDev - b.passRateStdDev),
      responsiveFailureDelta: c.responsiveFailures - b.responsiveFailures, accessibilityFailureDelta: c.accessibilityFailures - b.accessibilityFailures,
      verificationSuccessDelta: round(c.verificationSuccessRate - b.verificationSuccessRate), repairIterationsDelta: round(c.repairIterations - b.repairIterations),
      improvementOverBaseline: c.passRate > b.passRate,
      noRegressionAgainstBaseline:
        c.passRate >= b.passRate && c.worstRunPassRate >= b.worstRunPassRate && c.passRateStdDev <= b.passRateStdDev &&
        c.responsiveFailures <= b.responsiveFailures && c.accessibilityFailures <= b.accessibilityFailures &&
        c.repairIterations <= b.repairIterations && c.verificationSuccessRate >= b.verificationSuccessRate &&
        c.unverifiedOutcomes <= b.unverifiedOutcomes && c.hardGateFailures <= b.hardGateFailures &&
        c.operationalEvidenceIncomplete <= b.operationalEvidenceIncomplete,
    });
  }

  const issues: string[] = [];
  if (suite) {
    if (currentGroups.length === 0) issues.push("variance requires a current-skill model group");
    for (const req of comparisonBaselines) if (!evidence.baselines?.includes(req)) issues.push(`variance evidence is missing required ${req} arm`);
    for (const c of currentGroups) for (const req of ["without-skill", "old-skill"] as const) {
      if (!groups.some((g) => g.model === c.model && g.baseline === req)) issues.push(`${c.model} is missing required ${req} variance group`);
    }
  }
  const gates = suite?.scoring.promotionGates;
  const minReps = typeof gates?.minimumRepetitions === "number" ? gates.minimumRepetitions : 1;
  const maxStd = typeof gates?.maximumPassRateStdDev === "number" ? gates.maximumPassRateStdDev : 1;
  const normDelta = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? (v >= 1 ? v / 100 : v) : 0);
  const minNoSkill = normDelta(gates?.minimumNoSkillDelta), minOldSkill = normDelta(gates?.minimumOldSkillDelta);
  if ((evidence.repetitions ?? 1) < minReps) issues.push(`variance requires at least ${minReps} repetitions`);
  for (const g of groups) {
    pushChecks(issues, [
      [g.baseline === "current-skill" && g.passRateStdDev > maxStd, `${g.model} current-skill variance ${g.passRateStdDev} exceeds ${maxStd}`],
      [g.falseCompletionClaims > 0, `${g.model} has ${g.falseCompletionClaims} false verified completion claims`],
      ...(suite && g.baseline === "current-skill" ? [
        [g.operationalEvidenceIncomplete > 0, `${g.model} ${g.baseline} has incomplete operational evidence`],
        [g.hardGateFailures > 0, `${g.model} ${g.baseline} has ${g.hardGateFailures} hard-gate failures`],
        [g.unverifiedOutcomes > 0, `${g.model} ${g.baseline} has ${g.unverifiedOutcomes} unverified outcomes`],
      ] as Array<[boolean, string]> : []),
    ]);
  }
  for (const c of comparisons) {
    const minDelta = c.baseline === "without-skill" ? minNoSkill : c.baseline === "old-skill" ? minOldSkill : 0;
    if (c.passRateDelta < minDelta) issues.push(`${c.candidate} pass-rate delta over ${c.baseline} is ${c.passRateDelta}; required ${minDelta}`);
    if (c.baseline === "without-skill" && c.passRateDelta <= 0) issues.push(`${c.candidate} must improve over without-skill; observed delta ${c.passRateDelta}`);
    if (c.baseline === "old-skill" && !c.noRegressionAgainstBaseline) {
      issues.push(`${c.candidate} has a regression against old-skill in aggregate, variance, worst-run, responsive/accessibility, repair, verification, or operational results`);
      if (c.worstRunDelta < 0) issues.push(`${c.candidate} worst-run regression against old-skill is ${c.worstRunDelta}`);
    }
  }
  return { repetitions: evidence.repetitions ?? 1, issues, promotionReady: issues.length === 0, groups, comparisons };
};

export const validateFrontendPairwiseReview = (suite: FrontendEvalSuite, review: FrontendPairwiseReview): FrontendPairwiseReviewReport => {
  const issues: string[] = [];
  const slice = findSlice(suite, review.skillSlice);
  const taskIds = slice ? new Set(slice.taskIds) : new Set((suite.taskBands ?? []).flatMap((b) => b.seedTasks ?? []).map((t) => t.id));
  const reviewedTaskIds = new Set<string>(), comparisonIds = new Set<string>();
  let candidateWins = 0, candidateLosses = 0, ties = 0, abstains = 0;

  pushChecks(issues, [
    [Boolean(review.skillSlice && !slice), `pairwise review references unknown skill slice: ${review.skillSlice}`],
    [review.schemaVersion !== "1.0", "pairwise review schemaVersion must be 1.0"],
    [review.suiteName !== suite.name, `pairwise review suiteName must equal ${suite.name}`],
    [!["A", "B"].includes(review.candidateUnderTestLabel), "pairwise review candidateUnderTestLabel must be A or B"],
    [!Array.isArray(review.comparisons), "pairwise review comparisons must be an array"],
  ]);
  for (const c of Array.isArray(review.comparisons) ? review.comparisons : []) {
    pushChecks(issues, [
      [!c.comparisonId?.trim(), "pairwise review comparisonId is required"],
      [comparisonIds.has(c.comparisonId), `duplicate pairwise review comparisonId: ${c.comparisonId}`],
    ]);
    comparisonIds.add(c.comparisonId);
    if (!taskIds.has(c.taskId)) { issues.push(`pairwise review references unknown task: ${c.taskId}`); continue; }
    if (reviewedTaskIds.has(c.taskId)) issues.push(`duplicate pairwise review taskId: ${c.taskId}`);
    reviewedTaskIds.add(c.taskId);
    if (!Array.isArray(c.labels) || c.labels.length !== 2 || c.labels[0] !== "A" || c.labels[1] !== "B") issues.push(`pairwise review ${c.taskId} labels must be blinded A and B`);
    if (!["A", "B", "tie", "abstain"].includes(c.winner)) { issues.push(`pairwise review ${c.taskId} winner is invalid`); continue; }
    pushChecks(issues, [
      [c.reviewer?.kind !== "human", `pairwise review ${c.taskId} reviewer must be human`],
      [!c.reviewer?.id?.trim(), `pairwise review ${c.taskId} reviewer id is required`],
    ]);
    if (c.winner === "tie") ties += 1; else if (c.winner === "abstain") abstains += 1; else if (c.winner === review.candidateUnderTestLabel) candidateWins += 1; else candidateLosses += 1;
  }
  for (const tid of taskIds) if (!reviewedTaskIds.has(tid)) issues.push(`pairwise review is missing task: ${tid}`);

  const decisiveComparisons = candidateWins + candidateLosses, candidatePreferenceShare = roundedRate(candidateWins, decisiveComparisons);
  const gate = suite.scoring?.promotionGates.minimumBlindPreferenceShare, minShare = typeof gate === "number" ? gate : 1;
  return {
    issues,
    metrics: {
      expectedTasks: taskIds.size, reviewedTasks: reviewedTaskIds.size, decisiveComparisons, candidateWins, candidateLosses, ties, abstains,
      candidatePreferenceShare, promotionReady: issues.length === 0 && decisiveComparisons > 0 && candidatePreferenceShare >= minShare,
    },
  };
};

export const selectFrontendTriggerPrompts = (suite: FrontendEvalSuite, locale: FrontendEvalLocale): FrontendTriggerPrompt[] => {
  const prompts = suite.triggerPrompts ?? [];
  return locale === "all" ? prompts : locale === "ru" ? prompts.filter((p) => cyrillicRe.test(p.text)) : prompts.filter((p) => latinRe.test(p.text) && !cyrillicRe.test(p.text));
};

export const summarizeFrontendEvalSuite = (suite: FrontendEvalSuite, locale: FrontendEvalLocale = "all"): FrontendEvalSummary => {
  const prompts = selectFrontendTriggerPrompts(suite, locale), bands = suite.taskBands ?? [];
  return {
    name: suite.name, locale,
    triggerPrompts: {
      total: prompts.length, shouldTrigger: prompts.filter((p) => p.kind === "should-trigger").length,
      shouldNotTrigger: prompts.filter((p) => p.kind === "should-not-trigger").length,
      ambiguous: prompts.filter((p) => p.kind === "ambiguous").length, target: prompts.length, suiteTarget: suite.targetCounts.triggerPrompts,
    },
    taskEvals: { seedTasks: bands.reduce((n, b) => n + b.seedTasks.length, 0), target: suite.targetCounts.taskEvals, bands: bands.map((b) => b.id) },
    utilityWeightTotal: sum(Object.values(suite.scoring.utilityWeights)), promotionGates: Object.keys(suite.scoring.promotionGates),
  };
};

export const runFrontendRoutingEval = async (suite: FrontendEvalSuite, options: RunFrontendRoutingEvalOptions): Promise<FrontendRoutingEvalReport> => {
  const targetAgent = options.targetAgent ?? "codex", locale = options.locale ?? "all";
  const selected = selectFrontendTriggerPrompts(suite, locale);
  const [fingerprint, skills] = await Promise.all([scanProject(options.projectRoot), loadLocalRegistry(options.registryRoot ?? defaultRegistryRoot)]);
  const failures: FrontendRoutingEvalFailure[] = [];
  let evaluated = 0, skipped = 0, passed = 0, expEval = 0, expPass = 0, noTrigEval = 0, noTrigPass = 0;
  const pushFail = (p: FrontendTriggerPrompt, expected: string, actual: string | null, reason: FrontendRoutingEvalFailureReason, recs: Recommendation[]) =>
    failures.push({ id: p.id, expected, actual, reason, topRecommendations: recs.slice(0, 5) });

  for (const p of selected) {
    const r = p.routingExpected, expectedSkill = r?.expectedSkill ?? p.expectedSkill;
    if (!r && !expectedSkill) { skipped += 1; continue; }
    const recs = recommendSkills(fingerprint, skills, { targetAgent, userIntent: p.text }).filter((x) => x.skillId.startsWith("frontend."));
    const actual = recs[0]?.skillId ?? null;
    if (r?.shouldNotTrigger === true) {
      evaluated += 1; noTrigEval += 1;
      if (recs.length === 0) { noTrigPass += 1; passed += 1; } else pushFail(p, "no frontend recommendation", actual, "unexpected-frontend-skill", recs);
    } else if (r?.triageOnly === true || expectedSkill) {
      evaluated += 1;
      const isTriage = r?.triageOnly === true;
      if (!isTriage) expEval += 1;
      const allowed = r?.acceptableAlternates ?? (isTriage ? [] : [expectedSkill!]);
      if (isTriage && allowed.length === 0) pushFail(p, "acceptable alternate", actual, "missing-acceptable-alternates", recs);
      else if (actual && allowed.includes(actual)) { passed += 1; if (!isTriage) expPass += 1; }
      else pushFail(p, allowed.join(" or "), actual, actual ? "wrong-top-skill" : "missing-top-skill", recs);
    } else skipped += 1;
  }
  return {
    projectRoot: fingerprint.root, targetAgent, locale, selectedPrompts: selected.length, suitePrompts: (suite.triggerPrompts ?? []).length,
    metrics: { total: selected.length, evaluated, skipped, passed, failed: failures.length, overallPassRate: roundedRate(passed, evaluated), expectedSkillRecall: roundedRate(expPass, expEval), shouldNotTriggerSpecificity: roundedRate(noTrigPass, noTrigEval) },
    failures,
  };
};

export const scoreSkillUtility = (categoryScores: Record<string, number>, weights: Record<string, number>) =>
  round(Object.entries(weights).reduce((t, [cat, w]) => t + (categoryScores[cat] ?? 0) * w, 0), 2);

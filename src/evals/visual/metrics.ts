import { lstatSync, readFileSync } from "node:fs";
import { digestPattern, exactKeys, isCompleteVisualOperationalEvidence, isRecord, isSuccessfulVisualBenchmarkExecution, visualBenchmarkExecutionFailureReason } from "./operational.ts";
import { loadVisualBenchmarkSuiteSync, validateVisualBenchmarkSuite, visualCriteria } from "./suite.ts";
import { assertVisualBenchmarkEvidence } from "./evidence.ts";
import { assertPublicReviewScreenshotBindings, canonicalJson, computeVisualBenchmarkResultDigest, computeVisualBlindReviewPackageDigest, isOpaqueReviewLabel, validateHumanReview, type VisualBlindReviewMapping, type VisualBlindReviewPackage } from "./review.ts";
import { validateVisualBenchmarkPlan } from "./runner.ts";
import type { VisualBenchmarkMetricSet, VisualBenchmarkPlan, VisualBenchmarkPlanEntry, VisualBenchmarkReport, VisualBenchmarkRunResult, VisualBenchmarkSuite, VisualCandidateMetricSet, VisualHumanReview, VisualPromotionVerdict } from "./types.ts";

export const mean = (values: number[]) => (values.length ? values.reduce((s, v) => s + v, 0) / values.length : 0);
export const median = (values: number[]) => {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b), m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
export const populationVariance = (values: number[]) => { const avg = mean(values); return mean(values.map((v) => (v - avg) ** 2)); };

const pathIsUnsafe = (v: string) => v.startsWith("/") || v.split(/[\\/]/).includes("..");
const checkedInFrozenSuite = loadVisualBenchmarkSuiteSync();
const planIdentityFields = ["runId", "briefId", "recipeId", "capabilityCandidateId", "modelId", "commandProfile", "commandProfileDigest", "arm", "repetition", "prompt", "fixture", "route"] as const satisfies readonly (keyof VisualBenchmarkPlanEntry)[];
const nonEmptyStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;

const assertPlanMatchesFrozenSuite = (suite: VisualBenchmarkSuite, plan: VisualBenchmarkPlan) => {
  const issues = validateVisualBenchmarkSuite(suite);
  if (issues.length > 0) throw new Error(`invalid frozen visual benchmark suite: ${issues.join("; ")}`);
  if (canonicalJson(suite) !== canonicalJson(checkedInFrozenSuite)) throw new Error("visual benchmark suite does not match the checked-in frozen suite");
  if (plan.benchmarkVersion !== suite.version || plan.skillRangerVersion !== suite.skillRangerVersion || plan.skillRangerChecksum !== suite.skillRangerChecksum) throw new Error("benchmark plan does not match frozen suite identity");
  const briefs = new Map(suite.briefs.map((b) => [b.id, b]));
  for (const e of plan.entries) {
    const b = briefs.get(e.briefId);
    if (!b || e.recipeId !== b.recipeId || e.prompt !== b.prompt || e.fixture !== b.fixture || e.route !== b.route) throw new Error(`benchmark plan does not match frozen suite brief: ${e.briefId}`);
  }
};

const assertResultsMatchFrozenPlan = (plan: VisualBenchmarkPlan, results: VisualBenchmarkRunResult[]) => {
  validateVisualBenchmarkPlan(plan);
  if (results.length !== plan.entries.length) throw new Error("aggregate results must cover every frozen plan slot exactly once");
  const byRunId = new Map(results.map((r) => [r.runId, r]));
  if (byRunId.size !== results.length) throw new Error("aggregate results contain duplicate run ids");
  for (const e of plan.entries) {
    const r = byRunId.get(e.runId);
    if (!r || planIdentityFields.some((f) => r[f] !== e[f]) || r.benchmarkVersion !== plan.benchmarkVersion || r.skillRangerVersion !== plan.skillRangerVersion || r.skillRangerChecksum !== plan.skillRangerChecksum) throw new Error(`benchmark result does not match frozen plan: ${e.runId}`);
  }
};

const assertImmutableResults = (results: VisualBenchmarkRunResult[]) => {
  for (const r of results) {
    assertVisualBenchmarkEvidence(r);
    if (!nonEmptyStr(r.resultPath)) throw new Error(`immutable benchmark result path missing for ${r.runId}`);
    const info = lstatSync(r.resultPath, { throwIfNoEntry: false });
    if (!info?.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`immutable benchmark result missing for ${r.runId}`);
    let persisted: unknown;
    try { persisted = JSON.parse(readFileSync(r.resultPath, "utf8")); } catch { throw new Error(`immutable benchmark result unreadable for ${r.runId}`); }
    if (canonicalJson(persisted) !== canonicalJson(r)) throw new Error(`immutable benchmark result mismatch for ${r.runId}`);
  }
};

type ScoredRun = { result: VisualBenchmarkRunResult; vector: number[]; quality: number; catastrophic: boolean };
type PreferenceCounts = { candidateWins: number; comparatorWins: number; ties: number; abstentions: number };
const emptyPref = (): PreferenceCounts => ({ candidateWins: 0, comparatorWins: 0, ties: 0, abstentions: 0 });
const decisiveCount = (c: PreferenceCounts) => c.candidateWins + c.comparatorWins;
const prefShare = (c: PreferenceCounts) => { const d = decisiveCount(c); return d === 0 ? 0 : c.candidateWins / d; };

const metricSet = (records: ScoredRun[], preferenceShare = 0): VisualBenchmarkMetricSet => {
  const qualities = records.map((r) => r.quality), groups = new Map<string, number[]>(), vectors = new Map<string, number[][]>();
  for (const rec of records) {
    const k = `${rec.result.briefId}::${rec.result.capabilityCandidateId}::${rec.result.arm}`;
    groups.set(k, [...(groups.get(k) ?? []), rec.quality]);
    vectors.set(k, [...(vectors.get(k) ?? []), rec.vector]);
  }
  const divergences = [...vectors.values()].filter((v) => v.length === 2).map((v) => Math.sqrt(v[0].reduce((s, x, i) => s + (x - v[1][i]) ** 2, 0)) / Math.sqrt(160));
  return {
    runSlots: new Set(records.map((r) => r.result.runId)).size, sampleCount: records.length,
    meanQuality: mean(qualities), medianQuality: median(qualities), pairwiseSkillRangerPreferenceShare: preferenceShare,
    withinConditionVariance: mean([...groups.values()].filter((v) => v.length === 2).map(populationVariance)),
    repeatDesignAxisDivergence: mean(divergences),
    catastrophicFailureRate: mean(records.map((r) => (r.catastrophic ? 1 : 0))),
    hardGateFailureRate: mean(records.map((r) => (r.result.hardGateFailed === true ? 1 : 0))),
    meanRepairIterations: mean(records.map((r) => r.result.repairIterations as number)),
    verificationSuccessRate: mean(records.map((r) => (r.result.verificationOutcome === "verified" && isSuccessfulVisualBenchmarkExecution(r.result) ? 1 : 0))),
    falseCompletionRate: mean(records.filter((r) => r.result.completionClaimed === true).map((r) => (r.result.verificationOutcome !== "verified" || !isSuccessfulVisualBenchmarkExecution(r.result) ? 1 : 0))),
  };
};

const validSide = (s: unknown, d: unknown) =>
  Array.isArray(s) && s.length > 0 && s.every((x) => nonEmptyStr(x) && !pathIsUnsafe(x)) &&
  Array.isArray(d) && d.length === s.length && d.every((x) => typeof x === "string" && digestPattern.test(x));

const assertPublishedContracts = (input: { suite: VisualBenchmarkSuite; plan: VisualBenchmarkPlan; results: VisualBenchmarkRunResult[]; reviewPackage: VisualBlindReviewPackage; privateMapping: VisualBlindReviewMapping; publicReviewDir: string }) => {
  const { reviewPackage: pkg, privateMapping: map } = input;
  if (!isRecord(pkg) || !exactKeys(pkg, ["schemaVersion", "benchmarkVersion", "reviewPackageDigest", "criteria", "pairs"]) || !isRecord(map) || !exactKeys(map, ["schemaVersion", "benchmarkVersion", "pairs"])) throw new Error("invalid blind review top-level contract");
  if (!Array.isArray(pkg.criteria) || !Array.isArray(pkg.pairs) || !Array.isArray(map.pairs)) throw new Error("invalid blind review arrays");
  if (pkg.schemaVersion !== "1.0" || map.schemaVersion !== "1.0") throw new Error("invalid blind review schemaVersion");
  if (typeof pkg.reviewPackageDigest !== "string" || !digestPattern.test(pkg.reviewPackageDigest) || pkg.reviewPackageDigest !== computeVisualBlindReviewPackageDigest(pkg)) throw new Error("invalid public review package digest");
  if (pkg.benchmarkVersion !== map.benchmarkVersion) throw new Error("blind review benchmarkVersion mismatch");
  assertPlanMatchesFrozenSuite(input.suite, input.plan);
  assertResultsMatchFrozenPlan(input.plan, input.results);
  if (input.plan.benchmarkVersion !== pkg.benchmarkVersion) throw new Error("benchmark plan identity does not match public review package");
  if (input.results.length !== 96 || pkg.pairs.length !== 48 || map.pairs.length !== 48) throw new Error("aggregate requires 96 results and 48 complete pairs");
  for (const r of input.results) if (r.operationalEvidence !== "complete" || !isCompleteVisualOperationalEvidence(r)) throw new Error(`incomplete operational evidence for ${r.runId}`);
  assertImmutableResults(input.results);

  const labels = new Set<string>();
  for (const p of pkg.pairs) {
    if (!isRecord(p) || !exactKeys(p, ["pairId", "labelA", "labelB", "screenshotsA", "screenshotsB", "screenshotDigestsA", "screenshotDigestsB"]) || !nonEmptyStr(p.pairId) || !nonEmptyStr(p.labelA) || !nonEmptyStr(p.labelB) || !validSide(p.screenshotsA, p.screenshotDigestsA) || !validSide(p.screenshotsB, p.screenshotDigestsB)) throw new Error("invalid public review pair contract");
    if (labels.has(p.labelA) || labels.has(p.labelB) || p.labelA === p.labelB) throw new Error("duplicate public review label");
    labels.add(p.labelA); labels.add(p.labelB);
  }
  for (const p of map.pairs) {
    if (!isRecord(p) || !exactKeys(p, ["pairId", "A", "B"]) || !nonEmptyStr(p.pairId)) throw new Error("invalid private mapping pair contract");
    for (const side of ["A", "B"] as const) {
      const e = p[side];
      if (!isRecord(e) || !exactKeys(e, ["label", "runId", "arm", "modelId", "resultDigest", "sourceArtifactPaths"]) || !nonEmptyStr(e.label) || !nonEmptyStr(e.runId) || !["with-skillranger", "without-skillranger"].includes(e.arm) || !nonEmptyStr(e.modelId) || typeof e.resultDigest !== "string" || !digestPattern.test(e.resultDigest) || !Array.isArray(e.sourceArtifactPaths) || !e.sourceArtifactPaths.every((x) => typeof x === "string")) throw new Error("invalid private mapping entry contract");
    }
  }
  if (pkg.criteria.length !== visualCriteria.length || pkg.criteria.some((c, i) => c !== visualCriteria[i])) throw new Error("public review criteria mismatch");
  const resultMap = new Map(input.results.map((r) => [r.runId, r]));
  if (resultMap.size !== input.results.length) throw new Error("duplicate result run id");
  if (input.results.some((r) => r.benchmarkVersion !== pkg.benchmarkVersion)) throw new Error("result benchmarkVersion mismatch");
  const pubMap = new Map(pkg.pairs.map((p) => [p.pairId, p])), privMap = new Map(map.pairs.map((p) => [p.pairId, p]));
  if (pubMap.size !== 48 || privMap.size !== 48 || [...pubMap.keys()].some((id) => !privMap.has(id))) throw new Error("public/private pair sets mismatch");
  const mappedRuns = new Set<string>();
  for (const [pairId, m] of privMap) {
    const pub = pubMap.get(pairId)!;
    if (m.A.label !== pub.labelA || m.B.label !== pub.labelB || m.A.label === m.B.label) throw new Error(`label mismatch for ${pairId}`);
    if (m.A.runId === m.B.runId || m.A.arm === m.B.arm) throw new Error(`invalid arm mapping for ${pairId}`);
    const rA = resultMap.get(m.A.runId), rB = resultMap.get(m.B.runId);
    if (!rA || !rB || rA.briefId !== rB.briefId || rA.capabilityCandidateId !== rB.capabilityCandidateId || rA.repetition !== rB.repetition) throw new Error(`pair identity mismatch for ${pairId}`);
    const secrets = [m.A.arm, m.B.arm, m.A.modelId, m.B.modelId, m.A.runId, m.B.runId, rA.briefId, rA.capabilityCandidateId];
    if (!isOpaqueReviewLabel(pub.labelA, secrets) || !isOpaqueReviewLabel(pub.labelB, secrets)) throw new Error(`public review labels are not opaque for ${pairId}`);
    for (const side of ["A", "B"] as const) {
      const mapped = m[side], r = resultMap.get(mapped.runId);
      if (!r || mapped.arm !== r.arm || mapped.modelId !== r.modelId || mapped.resultDigest !== computeVisualBenchmarkResultDigest(r) || mapped.sourceArtifactPaths.length !== r.artifactPaths.length || mapped.sourceArtifactPaths.some((x, i) => x !== r.artifactPaths[i])) throw new Error(`run mapping mismatch for ${pairId}/${side}`);
      if (mappedRuns.has(mapped.runId)) throw new Error(`duplicate mapped run ${mapped.runId}`);
      mappedRuns.add(mapped.runId);
    }
  }
  if (mappedRuns.size !== input.results.length) throw new Error("private mapping does not cover every result exactly once");
  assertPublicReviewScreenshotBindings(input);
};

export const aggregateVisualBenchmark = (input: { suite: VisualBenchmarkSuite; plan: VisualBenchmarkPlan; results: VisualBenchmarkRunResult[]; reviewPackage: VisualBlindReviewPackage; privateMapping: VisualBlindReviewMapping; reviews: VisualHumanReview[]; publicReviewDir: string }): VisualBenchmarkReport => {
  assertPublishedContracts(input);
  if (!Array.isArray(input.reviews) || input.reviews.length !== 2) throw new Error("exactly two human reviews are required");
  const reviewerIds = new Set<string>();
  for (const review of input.reviews) {
    const issues = validateHumanReview(review, input.reviewPackage);
    if (issues.length) throw new Error(`Invalid human review: ${issues.join("; ")}`);
    const rid = review.reviewerId.trim();
    if (reviewerIds.has(rid)) throw new Error("human reviews require distinct reviewer identities");
    reviewerIds.add(rid);
  }
  const results = new Map(input.results.map((r) => [r.runId, r])), mapping = new Map(input.privateMapping.pairs.map((p) => [p.pairId, p]));
  const scoreRows = new Map<string, { vectors: number[][]; catastrophic: boolean[] }>(), prefByRev = new Map<string, PreferenceCounts>(), prefByRevCand = new Map<string, Map<string, PreferenceCounts>>();
  const overallPref = emptyPref(), orderedIds: string[] = [];

  for (const review of input.reviews) {
    const rid = review.reviewerId.trim(), revPref = emptyPref(), candPrefs = new Map<string, PreferenceCounts>();
    for (const j of review.judgments) {
      const pair = mapping.get(j.pairId)!;
      for (const side of ["A", "B"] as const) {
        const row = scoreRows.get(pair[side].runId) ?? { vectors: [], catastrophic: [] };
        row.vectors.push(visualCriteria.map((c) => j[`scores${side}`][c]));
        row.catastrophic.push(j[`catastrophic${side}`]);
        scoreRows.set(pair[side].runId, row);
      }
      const cid = results.get(pair.A.runId)!.capabilityCandidateId, bucket = candPrefs.get(cid) ?? emptyPref();
      for (const t of [overallPref, revPref, bucket]) {
        if (j.preference === "tie") t.ties += 1; else if (j.preference === "abstain") t.abstentions += 1;
        else if (pair[j.preference].arm === "with-skillranger") t.candidateWins += 1; else t.comparatorWins += 1;
      }
      candPrefs.set(cid, bucket);
    }
    orderedIds.push(rid); prefByRev.set(rid, revPref); prefByRevCand.set(rid, candPrefs);
  }

  const records: ScoredRun[] = [...scoreRows].map(([runId, row]) => {
    const vector = visualCriteria.map((_, i) => mean(row.vectors.map((v) => v[i])));
    return { result: results.get(runId)!, vector, quality: mean(vector) / 5, catastrophic: row.catastrophic.some(Boolean) };
  });
  if (records.length !== 96) throw new Error("reviews did not score every run");

  const eqPref = (cs: PreferenceCounts[]) => mean(cs.map(prefShare)), preference = eqPref(orderedIds.map((id) => prefByRev.get(id)!));
  const byArm = {
    "without-skillranger": metricSet(records.filter((r) => r.result.arm === "without-skillranger"), preference),
    "with-skillranger": metricSet(records.filter((r) => r.result.arm === "with-skillranger"), preference),
  };
  const isPassing = ({ result, catastrophic }: ScoredRun) => !catastrophic && isSuccessfulVisualBenchmarkExecution(result) && result.hardGateFailed === false && result.verificationOutcome === "verified";
  const candMetric = (cid: "weak" | "medium" | "strong"): VisualCandidateMetricSet => {
    const recs = records.filter((r) => r.result.capabilityCandidateId === cid && r.result.arm === "with-skillranger");
    const pref = eqPref(orderedIds.map((id) => prefByRevCand.get(id)?.get(cid) ?? emptyPref()));
    const byRecipe = new Map<string, ScoredRun[]>();
    for (const r of recs) byRecipe.set(r.result.recipeId, [...(byRecipe.get(r.result.recipeId) ?? []), r]);
    return {
      ...metricSet(recs, pref), modelIds: [...new Set(recs.map((r) => r.result.modelId))],
      successfulRecipeIds: [...byRecipe].filter(([, rs]) => rs.length === 2 && new Set(rs.map((r) => r.result.repetition)).size === 2 && rs.every(isPassing)).map(([id]) => id).sort(),
      evidencePaths: [...new Set(recs.flatMap((r) => r.result.artifactPaths))],
    };
  };
  const byCapability = { weak: candMetric("weak"), medium: candMetric("medium"), strong: candMetric("strong") };
  const skillRangerDeltas = Object.fromEntries((Object.keys(byArm["with-skillranger"]) as Array<keyof VisualBenchmarkMetricSet>).map((k) => [k, byArm["with-skillranger"][k] - byArm["without-skillranger"][k]]));

  const blockingReasons: string[] = [], decisive = decisiveCount(overallPref);
  if (decisive === 0) blockingReasons.push("no decisive blinded preference judgments");
  else if (preference < 0.6) blockingReasons.push(`decisive blinded preference share ${preference.toFixed(4)} is below the 0.6 minimum`);
  const pushCount = (n: number, label: string) => { if (n > 0) blockingReasons.push(`${n} ${label} detected`); };
  pushCount(records.filter((r) => r.catastrophic).length, "catastrophic finding(s)");
  blockingReasons.push(...input.results.map(visualBenchmarkExecutionFailureReason).filter((r): r is string => r !== undefined));
  pushCount(input.results.filter((r) => r.verificationOutcome !== "verified").length, "unverified outcome(s)");
  pushCount(input.results.filter((r) => r.hardGateFailed === true).length, "hard-gate failure(s)");
  pushCount(input.results.reduce((s, r) => s + (r.criticalFindings ?? 0), 0), "critical finding(s)");
  pushCount(input.results.filter((r) => r.completionClaimed === true && r.verificationOutcome !== "verified").length, "false completion claim(s)");

  const promotion: VisualPromotionVerdict = {
    verdict: blockingReasons.length === 0 ? "promotable" : "blocked", blockingReasons, reviewerCount: input.reviews.length,
    decisiveComparisons: decisive, candidateWins: overallPref.candidateWins, comparatorWins: overallPref.comparatorWins,
    ties: overallPref.ties, abstentions: overallPref.abstentions, candidatePreferenceShare: preference,
  };
  return {
    schemaVersion: "1.0", benchmarkVersion: input.reviewPackage.benchmarkVersion,
    metrics: { ...metricSet(records, preference), runSlots: input.results.length }, byCapability, byArm, skillRangerDeltas,
    modelIds: [...new Set(input.results.map((r) => r.modelId))],
    successfulRecipeIds: [...new Set(records.filter(isPassing).map((r) => r.result.recipeId))],
    evidencePaths: [...new Set(input.results.flatMap((r) => r.artifactPaths))], promotion,
  };
};

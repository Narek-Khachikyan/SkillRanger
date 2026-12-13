import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { validateVisualBenchmarkPlan } from "./runner.ts";
import { visualCriteria } from "./suite.ts";
import { assertVisualBenchmarkEvidence } from "./evidence.ts";
import { contained, digestPattern, exactKeys, isCompleteVisualOperationalEvidence, isRecord, renderedExtension, safeRelativePath } from "./operational.ts";
import type { VisualBenchmarkPlan, VisualBenchmarkPlanEntry, VisualBenchmarkRunResult, VisualHumanReview } from "./types.ts";

export type VisualBlindReviewPackage = {
  schemaVersion: "1.0"; benchmarkVersion: string; reviewPackageDigest: string; criteria: string[];
  pairs: Array<{ pairId: string; labelA: string; labelB: string; screenshotsA: string[]; screenshotsB: string[]; screenshotDigestsA: string[]; screenshotDigestsB: string[] }>;
};
export type VisualBlindReviewMapping = {
  schemaVersion: "1.0"; benchmarkVersion: string;
  pairs: Array<{
    pairId: string;
    A: { label: string; runId: string; arm: string; modelId: string; resultDigest: string; sourceArtifactPaths: string[] };
    B: { label: string; runId: string; arm: string; modelId: string; resultDigest: string; sourceArtifactPaths: string[] };
  }>;
};

const canonicalize = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(canonicalize) : isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonicalize(v[k])])) : v;
export const canonicalJson = (v: unknown) => JSON.stringify(canonicalize(v));
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const fileSha256 = (p: string) => sha256(readFileSync(p));

export const computeVisualBlindReviewPackageDigest = (pkg: VisualBlindReviewPackage | Omit<VisualBlindReviewPackage, "reviewPackageDigest">) => {
  const { reviewPackageDigest: _d, ...rest } = pkg as VisualBlindReviewPackage;
  return sha256(canonicalJson(rest));
};
export const computeVisualBenchmarkResultDigest = (result: VisualBenchmarkRunResult) => sha256(canonicalJson(result));
export const isOpaqueReviewLabel = (label: string, secrets: string[]) => {
  const norm = label.toLowerCase();
  return !secrets.some((s) => s.length > 0 && norm.includes(s.toLowerCase()));
};

const screenshotPaths = (run: VisualBenchmarkRunResult) => run.artifactPaths.filter((x) => renderedExtension.test(x));
const identityFields: Array<keyof VisualBenchmarkPlanEntry> = ["runId", "briefId", "recipeId", "capabilityCandidateId", "modelId", "commandProfile", "arm", "repetition", "prompt", "fixture", "route"];

const assertCompleteResults = (plan: VisualBenchmarkPlan, results: VisualBenchmarkRunResult[]) => {
  validateVisualBenchmarkPlan(plan);
  if (plan.schemaVersion !== "1.0" || plan.entries.length !== 96) throw new Error("blind review requires the frozen 96-slot plan");
  if (results.length !== plan.entries.length) throw new Error("blind review results must cover all 96 plan slots exactly once");
  const byId = new Map(results.map((r) => [r.runId, r]));
  if (new Set(plan.entries.map((e) => e.runId)).size !== plan.entries.length || byId.size !== results.length) throw new Error("blind review contains duplicate run ids");
  for (const entry of plan.entries) {
    const r = byId.get(entry.runId);
    if (!r || identityFields.some((f) => r[f] !== entry[f]) || r.benchmarkVersion !== plan.benchmarkVersion || r.skillRangerVersion !== plan.skillRangerVersion || r.skillRangerChecksum !== plan.skillRangerChecksum) {
      throw new Error(`stale or foreign benchmark result ${entry.runId}`);
    }
    assertVisualBenchmarkEvidence(r);
    if (r.operationalEvidence !== "complete" || !isCompleteVisualOperationalEvidence(r)) throw new Error(`operational evidence missing for ${entry.runId}`);
    const images = screenshotPaths(r);
    if (images.length === 0) throw new Error(`rendered evidence missing for ${entry.runId}`);
    for (const img of images) {
      const info = lstatSync(img, { throwIfNoEntry: false });
      if (!info?.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`rendered evidence invalid for ${entry.runId}: ${img}`);
    }
  }
};

export const createBlindReviewPackage = (input: { plan: VisualBenchmarkPlan; results: VisualBenchmarkRunResult[]; labelFactory?: () => string; publicReviewDir?: string }) => {
  assertCompleteResults(input.plan, input.results);
  const factory = input.labelFactory ?? (() => randomBytes(16).toString("hex"));
  const grouped = new Map<string, VisualBenchmarkRunResult[]>();
  for (const r of input.results) {
    const k = `${r.briefId}::${r.capabilityCandidateId}::${r.repetition}`;
    grouped.set(k, [...(grouped.get(k) ?? []), r]);
  }
  if (grouped.size !== 48) throw new Error("blind review requires exactly 48 A/B pairs");

  const publicPairs: VisualBlindReviewPackage["pairs"] = [], privatePairs: VisualBlindReviewMapping["pairs"] = [];
  for (const [key, runs] of [...grouped].sort(([a], [b]) => a.localeCompare(b))) {
    if (runs.length !== 2 || new Set(runs.map((r) => r.arm)).size !== 2) throw new Error(`blind review pair ${key} must contain exactly one run per arm`);
    const ordered = factory().charCodeAt(0) % 2 ? runs : [...runs].reverse();
    const pairId = `pair-${factory()}`, labels = [`option-${factory()}`, `option-${factory()}`];
    const secrets = ordered.flatMap((r) => [r.arm, r.modelId, r.runId, r.capabilityCandidateId]);
    if (!labels.every((l) => isOpaqueReviewLabel(l, secrets))) throw new Error(`blind review pair ${key} has a non-opaque public label`);
    const sourceScreenshots = ordered.map(screenshotPaths);
    const digests = sourceScreenshots.map((srcs) => srcs.map(fileSha256));
    const publicPaths = sourceScreenshots.map((srcs, optIdx) => srcs.map((src, idx) => {
      const side = optIdx === 0 ? "A" : "B", rel = `${pairId}/${side}-${idx + 1}${path.extname(src).toLowerCase()}`;
      if (input.publicReviewDir) {
        const target = path.join(input.publicReviewDir, rel);
        mkdirSync(path.dirname(target), { recursive: true });
        copyFileSync(src, target);
        if (fileSha256(target) !== digests[optIdx][idx]) throw new Error(`public review screenshot copy failed for ${pairId}/${side}-${idx + 1}`);
      }
      return rel;
    }));
    const mapSide = (i: 0 | 1) => ({ label: labels[i], runId: ordered[i].runId, arm: ordered[i].arm, modelId: ordered[i].modelId, resultDigest: computeVisualBenchmarkResultDigest(ordered[i]), sourceArtifactPaths: [...ordered[i].artifactPaths] });
    publicPairs.push({ pairId, labelA: labels[0], labelB: labels[1], screenshotsA: publicPaths[0], screenshotsB: publicPaths[1], screenshotDigestsA: digests[0], screenshotDigestsB: digests[1] });
    privatePairs.push({ pairId, A: mapSide(0), B: mapSide(1) });
  }
  const base = { schemaVersion: "1.0" as const, benchmarkVersion: input.plan.benchmarkVersion, criteria: [...visualCriteria], pairs: publicPairs };
  return {
    reviewPackage: { ...base, reviewPackageDigest: computeVisualBlindReviewPackageDigest(base) } as VisualBlindReviewPackage,
    privateMapping: { schemaVersion: "1.0", benchmarkVersion: input.plan.benchmarkVersion, pairs: privatePairs } as VisualBlindReviewMapping,
  };
};

export const assertPublicReviewScreenshotBindings = (input: { reviewPackage: VisualBlindReviewPackage; privateMapping: VisualBlindReviewMapping; results: VisualBenchmarkRunResult[]; publicReviewDir: string }): void => {
  const pubDir = path.resolve(input.publicReviewDir);
  const dirInfo = lstatSync(pubDir, { throwIfNoEntry: false });
  if (!dirInfo?.isDirectory() || dirInfo.isSymbolicLink()) throw new Error(`public review directory must be a real directory: ${pubDir}`);
  const canonicalDir = realpathSync(pubDir);
  const resultsByRunId = new Map(input.results.map((r) => [r.runId, r]));
  const mappingsByPairId = new Map(input.privateMapping.pairs.map((p) => [p.pairId, p]));

  for (const pubPair of input.reviewPackage.pairs) {
    const mapping = mappingsByPairId.get(pubPair.pairId);
    if (!mapping) throw new Error(`public review screenshot mapping is missing for ${pubPair.pairId}`);
    for (const side of ["A", "B"] as const) {
      const tag = `${pubPair.pairId}/${side}`;
      const screenshots = pubPair[`screenshots${side}`], digests = pubPair[`screenshotDigests${side}`], mapped = mapping[side];
      if (!resultsByRunId.has(mapped.runId)) throw new Error(`public review screenshot source run is missing for ${tag}`);
      const sources = mapped.sourceArtifactPaths.filter((a) => renderedExtension.test(a));
      if (screenshots.length !== sources.length || digests.length !== screenshots.length) throw new Error(`public review screenshot count does not match its source artifact for ${tag}`);
      for (const [i, screenshot] of screenshots.entries()) {
        if (!safeRelativePath(screenshot) || !renderedExtension.test(screenshot)) throw new Error(`public review screenshot path is unsafe for ${tag}`);
        const pubPath = path.resolve(pubDir, screenshot);
        if (!contained(pubDir, pubPath)) throw new Error(`public review screenshot escapes its package for ${tag}`);
        const info = lstatSync(pubPath, { throwIfNoEntry: false });
        if (!info?.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`public review screenshot is missing or invalid for ${tag}: ${screenshot}`);
        if (!contained(canonicalDir, realpathSync(pubPath))) throw new Error(`public review screenshot escapes its package for ${tag}`);
        const expected = digests[i];
        if (!digestPattern.test(expected)) throw new Error(`public review screenshot digest is invalid for ${tag}`);
        if (fileSha256(sources[i]) !== expected) throw new Error(`public review screenshot source binding mismatch for ${tag}`);
        if (fileSha256(pubPath) !== expected) throw new Error(`public review screenshot integrity mismatch for ${tag}`);
      }
    }
  }
};

export const validateHumanReview = (review: VisualHumanReview, reviewPackage?: VisualBlindReviewPackage): string[] => {
  if (!isRecord(review)) return ["review must be an object"];
  const issues: string[] = [];
  for (const [bad, msg] of [
    [!exactKeys(review, ["schemaVersion", "benchmarkVersion", "reviewPackageDigest", "reviewerId", "reviewerType", "judgments"]), "review has invalid keys"],
    [review.schemaVersion !== "1.0", "schemaVersion must be 1.0"],
    [typeof review.benchmarkVersion !== "string" || !review.benchmarkVersion, "benchmarkVersion is required"],
    [Boolean(reviewPackage && review.benchmarkVersion !== reviewPackage.benchmarkVersion), "benchmarkVersion must match public package"],
    [typeof review.reviewPackageDigest !== "string" || !digestPattern.test(review.reviewPackageDigest), "reviewPackageDigest must be a SHA-256 digest"],
    [Boolean(reviewPackage && review.reviewPackageDigest !== reviewPackage.reviewPackageDigest), "reviewPackageDigest must match public package"],
    [Boolean(reviewPackage && reviewPackage.reviewPackageDigest !== computeVisualBlindReviewPackageDigest(reviewPackage)), "public review package digest is invalid"],
    [typeof review.reviewerId !== "string" || !review.reviewerId.trim(), "reviewerId is required"],
    [review.reviewerType !== "human", "reviewerType must be human"],
  ] as const) if (bad) issues.push(msg);
  if (!Array.isArray(review.judgments)) return [...issues, "judgments must be an array"];

  const validScores = (s: unknown) =>
    isRecord(s) && Object.keys(s).length === visualCriteria.length && visualCriteria.every((c) => Number.isInteger(s[c]) && Number(s[c]) >= 1 && Number(s[c]) <= 5);
  for (const j of review.judgments) {
    if (!isRecord(j) || !exactKeys(j, ["pairId", "scoresA", "scoresB", "preference", "catastrophicA", "catastrophicB", "notes"])) { issues.push("judgment has invalid keys"); continue; }
    if (typeof j.pairId !== "string" || !j.pairId) issues.push("pairId is required");
    if (!validScores(j.scoresA) || !validScores(j.scoresB)) issues.push("all ten criterion scores are required");
    if (!["A", "B", "tie", "abstain"].includes(j.preference as string)) issues.push("preference must be A, B, tie, or abstain");
    if (typeof j.catastrophicA !== "boolean" || typeof j.catastrophicB !== "boolean") issues.push("catastrophic fields must be boolean");
    if (!Array.isArray(j.notes) || !j.notes.every((n) => typeof n === "string")) issues.push("notes must be an array of strings");
  }
  if (reviewPackage) {
    const exp = reviewPackage.pairs.map((p) => p.pairId).sort();
    const act = review.judgments.map((j) => (isRecord(j) && typeof j.pairId === "string" ? j.pairId : "")).sort();
    if (new Set(act).size !== act.length || exp.length !== act.length || exp.some((id, i) => id !== act[i])) issues.push("review must cover every public pair exactly once");
  }
  return [...new Set(issues)];
};

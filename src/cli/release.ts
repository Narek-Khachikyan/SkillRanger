import path from "node:path";
import { canonicalPath, isContained, readJson } from "./io.ts";
import type { FrontendTaskEvidence, loadFrontendEvalSuite } from "../evals/frontend.ts";
import type { ModelCapabilityRecord } from "../evals/visual/calibration.ts";
import { loadVisualBenchmarkSuite } from "../evals/visual/suite.ts";
import { atomicJson, bindVisualCandidateProfileDigests, validateVisualCandidates } from "../evals/visual/runner.ts";
import type { VisualBenchmarkPlan, VisualBenchmarkReport, VisualBenchmarkRunResult, VisualCapabilityCandidate, VisualHumanReview } from "../evals/visual/types.ts";
import type { VisualBlindReviewMapping, VisualBlindReviewPackage } from "../evals/visual/review.ts";
import { collectReleaseEvidenceFiles, evaluateReleaseHandoff, validateFrontendReleaseArtifacts } from "../release/certification.ts";
import { defaultFrontendEvalSuitePath, packageRoot } from "../paths.ts";

type Flags = Record<string, string | boolean | undefined>;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

const asPath = (flags: Flags, name: string) => {
  const v = flags[name];
  if (typeof v !== "string" || !v.trim()) throw new Error(`--${name} requires a path.`);
  return path.resolve(v);
};

const readWithIssue = async <T>(file: string | undefined, label: string, issues: string[], loader: (f: string) => Promise<T> = readJson): Promise<T | undefined> => {
  if (!file) { issues.push(`${label} is required`); return undefined; }
  try { return await loader(file); }
  catch (error) { issues.push(`${label} cannot be read: ${errMsg(error)}`); return undefined; }
};

const readVisualCandidates = async (file: string | undefined, issues: string[]): Promise<VisualCapabilityCandidate[] | undefined> => {
  const value = await readWithIssue<unknown>(file, "visual candidates", issues);
  if (value === undefined || !file) return undefined;
  try { return bindVisualCandidateProfileDigests(validateVisualCandidates(value), path.dirname(file)); }
  catch (error) { issues.push(`visual candidates are invalid: ${errMsg(error)}`); return undefined; }
};

const readRuns = async (file: string | undefined, issues: string[]) => {
  const value = await readWithIssue<unknown>(file, "visual results", issues);
  if (!isRecord(value) || !Array.isArray(value.runs)) {
    if (value !== undefined) issues.push("visual results must contain a runs array");
    return undefined;
  }
  return value.runs as VisualBenchmarkRunResult[];
};

const collectHandoffEvidence = async (input: {
  artifactReport: Awaited<ReturnType<typeof validateFrontendReleaseArtifacts>>;
  namedPaths: Array<[string | undefined, string]>;
  reviewPackagePath?: string;
  privateMappingPath?: string;
  visual?: { results: VisualBenchmarkRunResult[]; reviewPackage: VisualBlindReviewPackage };
  baseline?: FrontendTaskEvidence;
}) => {
  const entries = input.artifactReport.files.map((f) => ({ path: path.join(packageRoot, f.path), role: "release-artifact" }));
  const add = (file: string | undefined, role: string) => { if (file) entries.push({ path: file, role }); };
  for (const [file, role] of input.namedPaths) add(file, role);

  const sourceIssues: string[] = [];
  const publicReviewRoot = input.reviewPackagePath ? await canonicalPath(path.dirname(input.reviewPackagePath)) : undefined;
  if (input.reviewPackagePath && input.privateMappingPath && publicReviewRoot && isContained(publicReviewRoot, await canonicalPath(input.privateMappingPath))) {
    sourceIssues.push("private mapping must remain outside the public review tree");
  }
  if (input.visual) {
    for (const r of Array.isArray(input.visual.results) ? input.visual.results : []) {
      add(r.resultPath, "visual-run-result");
      for (const a of Array.isArray(r.artifactPaths) ? r.artifactPaths : []) {
        add(a, "visual-run-artifact");
        if (/\.(png|jpe?g|webp)$/i.test(a)) add(a, "visual-screenshot");
      }
    }
    if (input.reviewPackagePath) {
      for (const pair of Array.isArray(input.visual.reviewPackage.pairs) ? input.visual.reviewPackage.pairs : []) {
        for (const s of [...pair.screenshotsA, ...pair.screenshotsB]) {
          const sp = path.resolve(path.dirname(input.reviewPackagePath), s);
          if (path.isAbsolute(s) || s.replaceAll("\\", "/").split("/").includes("..") || (publicReviewRoot && !isContained(publicReviewRoot, await canonicalPath(sp)))) {
            sourceIssues.push(`public review screenshot escapes the review package: ${s}`);
            continue;
          }
          add(sp, "public-review-screenshot");
        }
      }
    }
    if (!Array.isArray(input.visual.reviewPackage?.pairs)) sourceIssues.push("public review package must contain a pairs array");
  }
  if (input.baseline) {
    if (!Array.isArray(input.baseline.runs)) sourceIssues.push("baseline evidence must contain a runs array");
    else for (const run of input.baseline.runs) for (const a of Array.isArray(run.artifacts) ? run.artifacts : []) add(a.path, "baseline-artifact");
  }
  const collected = await collectReleaseEvidenceFiles(entries);
  return { ...collected, issues: [...new Set([...sourceIssues, ...collected.issues])] };
};

const validateBackendReleaseArtifacts = async () => {
  try {
    const r = await readJson<{ releaseVersion: string; domainId: string }>(path.join(packageRoot, "domains/backend/release.json"));
    if (r.domainId !== "backend") throw new Error("backend release domainId must be backend");
    if (!r.releaseVersion) throw new Error("backend releaseVersion missing");
    return { ok: true, releaseVersion: r.releaseVersion, issues: [] as string[] };
  } catch (error) { return { ok: false, releaseVersion: "unknown", issues: [errMsg(error)] }; }
};

export const handleReleaseCommand = async (input: { command: string; flags: Flags }): Promise<boolean> => {
  if (input.command === "release:validate") {
    const [fe, be] = await Promise.all([validateFrontendReleaseArtifacts(), validateBackendReleaseArtifacts()]);
    if (input.flags.json) {
      console.log(JSON.stringify(fe, null, 2));
      console.log(JSON.stringify({ backend: be }, null, 2));
    } else {
      console.log([
        `Frontend release artifacts: ${fe.ok ? "valid" : "blocked"}`,
        `Release: ${fe.releaseVersion} · package ${fe.packageVersion || "missing"}`,
        `Rule contract: ${fe.ruleContract.ruleCount} rules across ${fe.ruleContract.families.length} families; ${fe.ruleContract.examplePackCount} example packs; ${fe.ruleContract.assetCount} assets`,
        ...fe.issues.map((i) => `- ${i}`),
        `Backend release artifacts: ${be.ok ? "valid" : "blocked"} (${be.releaseVersion})`,
        ...be.issues.map((i) => `- ${i}`),
      ].join("\n"));
    }
    if (!fe.ok || !be.ok) process.exitCode = 1;
    return true;
  }
  if (input.command !== "release:certify") return false;

  const outputPath = asPath(input.flags, "output");
  const sourceIssues: string[] = [];
  const visualSuitePath = path.join(packageRoot, "evals/frontend/visual-benchmark/suite.json");
  const baselineSuitePath = defaultFrontendEvalSuitePath;
  const [visualCandidatesPath, visualPlanPath, visualResultsPath, visualReportPath, reviewPackagePath, privateMappingPath, capabilityRecordPath, baselineEvidencePath] = [
    "visual-candidates", "visual-plan", "visual-results", "visual-report",
    "review-package", "private-mapping", "capability-record", "baseline-evidence",
  ].map((name) => { try { return asPath(input.flags, name); } catch (e) { sourceIssues.push(errMsg(e)); return undefined; } });
  const reviewPaths = typeof input.flags["human-review"] === "string"
    ? input.flags["human-review"].split(",").map((f) => f.trim()).filter(Boolean).map((f) => path.resolve(f)) : [];
  if (reviewPaths.length !== 2) sourceIssues.push("exactly two --human-review files are required");

  const [artifactReport, visualSuite, candidates, plan, results, reviewPackage, privateMapping, capabilityRecord, aggregateReport, baselineSuite, baselineEvidence, ...reviews] = await Promise.all([
    validateFrontendReleaseArtifacts(),
    readWithIssue(visualSuitePath, "visual benchmark suite", sourceIssues, loadVisualBenchmarkSuite),
    readVisualCandidates(visualCandidatesPath, sourceIssues),
    readWithIssue<VisualBenchmarkPlan>(visualPlanPath, "visual plan", sourceIssues),
    readRuns(visualResultsPath, sourceIssues),
    readWithIssue<VisualBlindReviewPackage>(reviewPackagePath, "public review package", sourceIssues),
    readWithIssue<VisualBlindReviewMapping>(privateMappingPath, "private mapping", sourceIssues),
    readWithIssue<ModelCapabilityRecord>(capabilityRecordPath, "capability record", sourceIssues),
    readWithIssue<VisualBenchmarkReport>(visualReportPath, "visual aggregate report", sourceIssues),
    readWithIssue<Awaited<ReturnType<typeof loadFrontendEvalSuite>>>(baselineSuitePath, "baseline suite", sourceIssues),
    readWithIssue<FrontendTaskEvidence>(baselineEvidencePath, "baseline evidence", sourceIssues),
    ...reviewPaths.map((file, i) => readWithIssue<VisualHumanReview>(file, `human review ${i + 1}`, sourceIssues)),
  ]);

  const visual = visualSuite && candidates && plan && results && reviewPackage && privateMapping && capabilityRecord && aggregateReport && reviews.length === 2 && reviews.every(Boolean)
    ? { suite: visualSuite, candidates, plan, results, reviewPackage, privateMapping, capabilityRecord, aggregateReportPath: visualReportPath!, publicReviewDir: path.dirname(reviewPackagePath!), reviews: reviews as VisualHumanReview[], aggregateReport }
    : undefined;
  const commandProfiles: Array<[string, string]> = candidates && visualCandidatesPath
    ? candidates.map((c) => [path.resolve(path.dirname(visualCandidatesPath), c.commandProfile), `visual-command-profile-${c.id}`]) : [];
  const evidence = await collectHandoffEvidence({
    artifactReport,
    namedPaths: [
      [visualSuitePath, "visual-suite"], [visualCandidatesPath, "visual-candidates"], ...commandProfiles,
      [visualPlanPath, "visual-plan"], [visualResultsPath, "visual-results"], [visualReportPath, "visual-aggregate"],
      [reviewPackagePath, "public-review-package"], [privateMappingPath, "private-mapping"], [capabilityRecordPath, "capability-record"],
      ...reviewPaths.map((f, i): [string, string] => [f, `human-review-${i + 1}`]),
      [baselineSuitePath, "baseline-suite"], [baselineEvidencePath, "baseline-evidence"],
    ],
    reviewPackagePath, privateMappingPath,
    visual: visual ? { results: visual.results, reviewPackage: visual.reviewPackage } : undefined,
    baseline: baselineEvidence,
  });
  const handoff = evaluateReleaseHandoff({
    releaseArtifacts: artifactReport, visual,
    baseline: baselineSuite && baselineEvidence ? { suite: baselineSuite, evidence: baselineEvidence } : undefined,
    sourceIssues: [...sourceIssues, ...evidence.issues], evidenceFiles: evidence.files,
  });
  await atomicJson(outputPath, handoff);
  if (input.flags.json) console.log(JSON.stringify(handoff, null, 2));
  else console.log([`Release ${handoff.releaseVersion}: ${handoff.verdict}`, `Evidence files: ${handoff.evidenceBundle.files.length}`, ...handoff.blockingReasons.map((r) => `- ${r}`), `Handoff written to ${outputPath}`].join("\n"));
  if (handoff.verdict !== "promotable") process.exitCode = 1;
  return true;
};

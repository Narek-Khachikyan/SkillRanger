import path from "node:path";
import { canonicalPath, isContained, readJson } from "./io.ts";
import { calibrateCapabilityRecord } from "../evals/visual/calibration.ts";
import { aggregateVisualBenchmark } from "../evals/visual/metrics.ts";
import { createBlindReviewPackage } from "../evals/visual/review.ts";
import { atomicJson, bindVisualCandidateProfileDigests, executeVisualBenchmarkPlan, generateVisualBenchmarkPlan, validateVisualCandidates } from "../evals/visual/runner.ts";
import { loadVisualBenchmarkSuite } from "../evals/visual/suite.ts";
import type { VisualBenchmarkPlan, VisualBenchmarkReport, VisualBenchmarkRunResult, VisualCapabilityCandidate, VisualHumanReview } from "../evals/visual/types.ts";

type Flags = Record<string, string | boolean>;
const required = (flags: Flags, name: string) => {
  const value = flags[name];
  if (typeof value !== "string" || !value.trim()) throw new Error(`--${name} is required`);
  return value;
};
const outputJson = (file: string, value: unknown) => atomicJson(path.resolve(file), value);
const candidatesFrom = async (flags: Flags): Promise<VisualCapabilityCandidate[]> => {
  const file = path.resolve(required(flags, "candidates"));
  return bindVisualCandidateProfileDigests(validateVisualCandidates(await readJson<unknown>(file)), path.dirname(file));
};

const assertReviewOutputsSeparated = async (publicOutput: string, privateOutput: string) => {
  const [pub, priv] = await Promise.all([canonicalPath(publicOutput), canonicalPath(privateOutput)]);
  if (pub === priv || isContained(path.dirname(pub), priv) || isContained(priv, pub) || isContained(pub, priv)) {
    throw new Error("private mapping output must be outside the public review tree");
  }
};

const relativeEvidence = (reportPath: string, evidencePaths: string[]) => evidencePaths.map((evidence) => {
  const rel = path.relative(path.dirname(path.resolve(reportPath)), path.resolve(evidence)).replace(/\\/g, "/");
  if (!rel || rel.split("/").includes("..")) throw new Error(`candidate evidence is outside the report tree: ${evidence}`);
  return rel;
});

export const handleVisualEvalCommand = async (input: { command?: string; flags: Flags }): Promise<boolean> => {
  if (input.command !== "eval:visual") return false;
  const { flags } = input;
  const actions = ["plan", "run", "prepare-review", "aggregate", "calibrate"].filter((key) => flags[key]);
  if (actions.length !== 1) throw new Error("choose exactly one visual benchmark action");
  const suite = await loadVisualBenchmarkSuite(typeof flags.suite === "string" ? flags.suite : undefined);
  let result: unknown;

  if (actions[0] === "plan") {
    result = generateVisualBenchmarkPlan({ suite, candidates: await candidatesFrom(flags) });
    if (typeof flags.output === "string") await outputJson(flags.output, result);
  } else if (actions[0] === "run") {
    const plan = generateVisualBenchmarkPlan({ suite, candidates: await candidatesFrom(flags) });
    const output = required(flags, "output");
    const artifactDir = typeof flags.artifacts === "string" && flags.artifacts.trim() ? flags.artifacts : output;
    result = await executeVisualBenchmarkPlan({
      plan, commandTemplate: required(flags, "command"), outputDir: artifactDir,
      projectRoot: typeof flags.project === "string" ? flags.project : undefined,
      dryRun: Boolean(flags["dry-run"]), resume: Boolean(flags.resume),
      timeoutPerRunMs: typeof flags.timeout === "string" ? Number(flags.timeout) : undefined,
    });
    await outputJson(typeof flags.artifacts === "string" ? output : path.join(output, "index.json"), result);
  } else if (actions[0] === "prepare-review") {
    const [plan, index] = await Promise.all([readJson<VisualBenchmarkPlan>(required(flags, "plan-file")), readJson<{ runs: VisualBenchmarkRunResult[] }>(required(flags, "results"))]);
    const publicOutput = required(flags, "public-review-output");
    const privateOutput = required(flags, "private-mapping-output");
    await assertReviewOutputsSeparated(publicOutput, privateOutput);
    const prepared = createBlindReviewPackage({ plan, results: index.runs, publicReviewDir: path.dirname(path.resolve(publicOutput)) });
    await Promise.all([outputJson(publicOutput, prepared.reviewPackage), outputJson(privateOutput, prepared.privateMapping)]);
    result = { publicReviewOutput: path.resolve(publicOutput), privateMappingOutput: path.resolve(privateOutput), pairs: prepared.reviewPackage.pairs.length };
  } else if (actions[0] === "aggregate") {
    const reviewPackagePath = required(flags, "review-package");
    const privateMappingPath = required(flags, "private-mapping");
    await assertReviewOutputsSeparated(reviewPackagePath, privateMappingPath);
    const [plan, index, reviewPackage, privateMapping, reviews] = await Promise.all([
      readJson<VisualBenchmarkPlan>(required(flags, "plan-file")),
      readJson<{ runs: VisualBenchmarkRunResult[] }>(required(flags, "results")),
      readJson<any>(reviewPackagePath),
      readJson<any>(privateMappingPath),
      Promise.all(required(flags, "human-review").split(",").filter(Boolean).map((file) => readJson<VisualHumanReview>(file))),
    ]);
    result = aggregateVisualBenchmark({ suite, plan, results: index.runs, reviewPackage, privateMapping, reviews, publicReviewDir: path.dirname(path.resolve(reviewPackagePath)) });
    if (typeof flags.output === "string") await outputJson(flags.output, result);
  } else if (actions[0] === "calibrate") {
    const reportPath = required(flags, "report");
    const report = await readJson<VisualBenchmarkReport>(reportPath);
    if (report.promotion?.verdict !== "promotable") throw new Error("visual benchmark report is not promotable; calibration requires promotion.verdict=promotable");
    const candidateId = required(flags, "candidate");
    const metrics = ["weak", "medium", "strong"].includes(candidateId) ? report.byCapability[candidateId as keyof typeof report.byCapability] : undefined;
    if (!metrics) throw new Error(`candidate not found: ${candidateId}`);
    result = calibrateCapabilityRecord({
      benchmarkVersion: report.benchmarkVersion, candidateId, sampleCount: metrics.sampleCount, meanQuality: metrics.meanQuality,
      catastrophicFailureRate: metrics.catastrophicFailureRate, verificationSuccessRate: metrics.verificationSuccessRate,
      withinConditionVariance: metrics.withinConditionVariance, meanRepairIterations: metrics.meanRepairIterations,
      modelIds: metrics.modelIds, successfulRecipeIds: metrics.successfulRecipeIds, evidencePaths: relativeEvidence(reportPath, metrics.evidencePaths),
    });
    if (typeof flags.output === "string") await outputJson(flags.output, result);
  }
  console.log(JSON.stringify(result, null, 2));
  return true;
};

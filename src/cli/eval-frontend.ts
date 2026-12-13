import path from "node:path";
import { writeFile } from "node:fs/promises";
import {
  loadFrontendEvalSuite, loadFrontendPairwiseReview, loadFrontendTaskEvidence,
  runFrontendRoutingEval, summarizeFrontendEvalSuite, summarizeFrontendVariance,
  validateFrontendEvalSuite, validateFrontendPairwiseReview, validateFrontendTaskEvidence,
  type FrontendEvalLocale,
} from "../evals/frontend.ts";
import {
  BASELINE_KINDS, executeRunPlan, generateRunPlan, printRunPlan,
  type BaselineConfigMap, type BaselineKind,
} from "../evals/runner.ts";
import { asPositiveInteger, asString, optString, printJson, type CommandArgs } from "./helpers.ts";

export const handleEvalFrontend = async ({ flags }: CommandArgs) => {
  const suite = await loadFrontendEvalSuite(optString(flags.suite) ? path.resolve(flags.suite as string) : undefined);
  const issues = validateFrontendEvalSuite(suite);
  const projectRoot = optString(flags.project) ? path.resolve(flags.project as string) : undefined;
  const targetAgent = asString(flags.target, "codex");
  const localeValue = flags.locale ?? "all";
  if (typeof localeValue !== "string" || !["en", "ru", "all"].includes(localeValue)) throw new Error("--locale must be one of: en, ru, all.");
  const locale = localeValue as FrontendEvalLocale;

  if (flags["run-tasks"]) {
    if (issues.length > 0) throw new Error(`Frontend eval suite validation failed: ${issues.join("; ")}`);
    const baselines = asString(flags.baselines, "without-skill,old-skill,current-skill").split(",").map((b) => b.trim()).filter(Boolean) as BaselineKind[];
    for (const b of baselines) if (!BASELINE_KINDS.includes(b)) throw new Error(`Invalid baseline: ${b}. Must be one of: ${BASELINE_KINDS.join(", ")}`);
    const commandTemplate = optString(flags.command);
    if (!commandTemplate) throw new Error("--command is required with --run-tasks.");
    if (!projectRoot) throw new Error("--project is required with --run-tasks.");
    const outputDir = optString(flags.output) ? path.resolve(flags.output as string) : path.resolve("evals", "frontend", "results", `run-${Date.now()}`);
    const dryRun = Boolean(flags["dry-run"]);
    const resume = Boolean(flags.resume);
    const meta: BaselineConfigMap = optString(flags["baseline-fixture-metadata"]) ? JSON.parse(flags["baseline-fixture-metadata"] as string) as BaselineConfigMap : {};
    for (const b of baselines) if (!meta[b]) meta[b] = { kind: b };
    const plan = generateRunPlan(suite, {
      baselines, filter: optString(flags.filter)?.split(",").map((f) => f.trim()).filter(Boolean),
      repetitions: asPositiveInteger(flags.repetitions, "--repetitions") ?? 1, skillSlice: optString(flags["skill-slice"]),
    });
    if (!dryRun && !resume && await loadFrontendTaskEvidence(path.join(outputDir, "task-evidence.json")).catch(() => undefined)) {
      console.error(`Output directory ${outputDir} already contains task evidence. Use --resume to continue or remove the directory first.`);
      process.exitCode = 1;
      return;
    }
    if (!flags.json) {
      console.log("Run plan:");
      printRunPlan(plan, meta);
      if (dryRun) { console.log("Dry-run mode. No commands were executed."); return; }
      if (resume) console.log("Resume mode: skipping tasks with existing results.");
      console.log(`Executing ${plan.entries.length} runs...`);
    }
    const evidence = await executeRunPlan({
      plan, commandTemplate, outputDir, projectRoot, dryRun, resume, baselinesConfig: meta,
      timeoutPerRunMs: asPositiveInteger(flags.timeout, "--timeout"), quiet: Boolean(flags.json),
    });
    if (flags.json) { printJson(evidence); return; }
    if (!dryRun) {
      const evidencePath = path.join(outputDir, "task-evidence.json");
      await writeFile(evidencePath, JSON.stringify(evidence, null, 2));
      console.log(`\nDone. Evidence written to ${evidencePath}`);
    } else console.log("\nDry-run mode. No commands were executed.");
    return;
  }

  const runRouting = Boolean(flags["run-routing"]);
  if (runRouting && !projectRoot) throw new Error("--project is required with --run-routing.");
  if (flags["verify-task-evidence"] === true) throw new Error("--verify-task-evidence requires a JSON evidence path.");
  if (flags["verify-pairwise-review"] === true) throw new Error("--verify-pairwise-review requires a JSON review path.");
  const taskEvidencePath = optString(flags["verify-task-evidence"]) ? path.resolve(flags["verify-task-evidence"] as string) : undefined;
  const pairwiseReviewPath = optString(flags["verify-pairwise-review"]) ? path.resolve(flags["verify-pairwise-review"] as string) : undefined;
  if (flags["summarize-variance"] === true && !taskEvidencePath) throw new Error("--summarize-variance requires --verify-task-evidence.");

  const routingEval = runRouting && projectRoot ? await runFrontendRoutingEval(suite, { projectRoot, targetAgent, locale }) : undefined;
  const loadedTaskEvidence = taskEvidencePath ? await loadFrontendTaskEvidence(taskEvidencePath) : undefined;
  const taskEvidence = loadedTaskEvidence ? validateFrontendTaskEvidence(suite, loadedTaskEvidence) : undefined;
  const varianceSummary = loadedTaskEvidence && flags["summarize-variance"] ? summarizeFrontendVariance(loadedTaskEvidence, suite) : undefined;
  const pairwiseReview = pairwiseReviewPath ? validateFrontendPairwiseReview(suite, await loadFrontendPairwiseReview(pairwiseReviewPath)) : undefined;
  const summary = summarizeFrontendEvalSuite(suite, locale);
  const report = {
    ok: issues.length === 0 && (!routingEval || routingEval.failures.length === 0) && (!taskEvidence || taskEvidence.metrics.promotionReady)
      && (!varianceSummary || varianceSummary.promotionReady) && (!pairwiseReview || pairwiseReview.metrics.promotionReady),
    issues, locale, summary,
    ...(routingEval ? { routingEval } : {}), ...(taskEvidence ? { taskEvidence } : {}),
    ...(varianceSummary ? { varianceSummary } : {}), ...(pairwiseReview ? { pairwiseReview } : {}),
  };

  if (flags.json) printJson(report);
  else {
    const lines = [
      `Frontend eval suite: ${summary.name}`, `Locale: ${locale}`,
      `Trigger prompts: ${summary.triggerPrompts.total}/${summary.triggerPrompts.target} selected; suite target: ${summary.triggerPrompts.suiteTarget}`,
      `Task evals: ${summary.taskEvals.seedTasks}/${summary.taskEvals.target} seeded`,
      `Task bands: ${summary.taskEvals.bands.join(", ")}`, `Promotion gates: ${summary.promotionGates.join(", ")}`,
    ];
    if (routingEval) {
      lines.push(
        `Routing eval: ${routingEval.metrics.passed}/${routingEval.metrics.evaluated} passed (${routingEval.metrics.overallPassRate.toFixed(3)})`,
        `Expected skill recall: ${routingEval.metrics.expectedSkillRecall.toFixed(3)}`,
        `Should-not-trigger specificity: ${routingEval.metrics.shouldNotTriggerSpecificity.toFixed(3)}`,
        ...routingEval.failures.map((f) => `Failure: ${f.id} expected ${f.expected}, received ${f.actual ?? "none"} (${f.reason})`),
      );
    }
    if (taskEvidence) {
      lines.push(
        `Task evidence: ${taskEvidence.metrics.recordedTasks}/${taskEvidence.metrics.expectedTasks} tasks; ${taskEvidence.metrics.passedAssertions} passed assertions`,
        `Task-evidence promotion gate: ${taskEvidence.metrics.promotionReady ? "ready" : "blocked"}`,
        ...taskEvidence.issues.map((i) => `Task evidence issue: ${i}`),
      );
    }
    if (varianceSummary) {
      lines.push(
        `Variance: ${varianceSummary.repetitions} repetitions across ${varianceSummary.groups.length} model/baseline groups`,
        `Variance promotion gate: ${varianceSummary.promotionReady ? "ready" : "blocked"}`,
        ...varianceSummary.groups.map((g) => `${g.model} ${g.baseline}: mean ${g.passRate.toFixed(3)}, worst ${g.worstRunPassRate.toFixed(3)}, stddev ${g.passRateStdDev.toFixed(3)}, responsive failures ${g.responsiveFailures}, accessibility failures ${g.accessibilityFailures}, repairs/run ${g.repairIterations.toFixed(3)}, verification ${g.verificationSuccessRate.toFixed(3)}, unverified ${g.unverifiedOutcomes}, hard-gate failures ${g.hardGateFailures}, incomplete operational evidence ${g.operationalEvidenceIncomplete}`),
        ...varianceSummary.comparisons.map((c) => `Comparison ${c.candidate} vs ${c.baseline}: pass delta ${c.passRateDelta.toFixed(3)}, worst delta ${c.worstRunDelta.toFixed(3)}, variance delta ${c.varianceDelta.toFixed(3)}, responsive delta ${c.responsiveFailureDelta}, accessibility delta ${c.accessibilityFailureDelta}, verification delta ${c.verificationSuccessDelta.toFixed(3)}, repairs delta ${c.repairIterationsDelta.toFixed(3)}, improvement ${c.improvementOverBaseline ? "yes" : "no"}, no regression ${c.noRegressionAgainstBaseline ? "yes" : "no"}`),
        ...varianceSummary.issues.map((i) => `Variance issue: ${i}`),
      );
    }
    if (pairwiseReview) {
      lines.push(
        `Pairwise review: ${pairwiseReview.metrics.reviewedTasks}/${pairwiseReview.metrics.expectedTasks} tasks; candidate preference ${pairwiseReview.metrics.candidatePreferenceShare.toFixed(3)}`,
        `Pairwise promotion gate: ${pairwiseReview.metrics.promotionReady ? "ready" : "blocked"}`,
        ...pairwiseReview.issues.map((i) => `Pairwise review issue: ${i}`),
      );
    }
    lines.push(...issues.map((i) => `Issue: ${i}`));
    console.log(lines.join("\n"));
  }
  const failures: Array<[boolean, string]> = [
    [issues.length > 0, "Frontend eval suite validation failed."],
    [Boolean(routingEval && routingEval.failures.length > 0), "Frontend routing evaluation failed."],
    [Boolean(taskEvidence && !taskEvidence.metrics.promotionReady), "Frontend task evidence promotion gate failed."],
    [Boolean(varianceSummary && !varianceSummary.promotionReady), "Frontend variance promotion gate failed."],
    [Boolean(pairwiseReview && !pairwiseReview.metrics.promotionReady), "Frontend pairwise review promotion gate failed."],
  ];
  const failed = failures.find(([cond]) => cond);
  if (failed) throw new Error(failed[1]);
};

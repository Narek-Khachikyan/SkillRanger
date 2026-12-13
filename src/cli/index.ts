#!/usr/bin/env node
import path from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as readline from "node:readline";
import { fileURLToPath } from "node:url";
import { scanProject } from "../scanner/index.ts";
import { loadLocalRegistry, findSkill, validateLocalRegistry } from "../registry/index.ts";
import { groupRecommendationsByLane, recommendSkills } from "../recommender/index.ts";
import { auditSkill } from "../audit/index.ts";
import { detectInstalledAgents, getAdapter } from "../installers/codex.ts";
import { setupAgentTypes, type SetupAgentType } from "../installers/agents.ts";
import { planSkillRangerAgentContext, upsertSkillRangerAgentContext } from "../installers/agent-context.ts";
import { verifyInstalledSkills } from "../installers/verify.ts";
import { applyUninstall, planUninstall } from "../installers/uninstall.ts";
import { readLockfile } from "../lockfile/index.ts";
import {
  loadFrontendEvalSuite, loadFrontendPairwiseReview, loadFrontendTaskEvidence,
  runFrontendRoutingEval, summarizeFrontendEvalSuite, summarizeFrontendVariance,
  validateFrontendEvalSuite, validateFrontendPairwiseReview, validateFrontendTaskEvidence,
  type FrontendEvalLocale,
} from "../evals/frontend.ts";
import { defaultRegistryRoot, packageRoot } from "../paths.ts";
import "../domains/bundled.ts";
import { getDomainPack, inspectDomainPack, listDomainPacks } from "../domains/registry.ts";
import {
  compileDesignFile, createBrowserObservationPlan, createDesignBriefScaffold,
  executeBrowserObservationPlan, loadFrontendRecipes, readJsonArtifact, recommendFrontendRecipe,
  validateDesignBrief, validateDesignDirection, validateDesignResult, validateFrontendSourceFiles,
  type BrowserObservation, type DesignBrief, type DesignDirection,
} from "../domains/frontend/design/index.ts";
import { createRepairRequest } from "../runtime/verification.ts";
import type { VerificationReport } from "../runtime/types.ts";
import { bundleFrontendCraft } from "../release/craft-bundle.ts";
import { BASELINE_KINDS, executeRunPlan, generateRunPlan, printRunPlan, type BaselineConfigMap, type BaselineKind } from "../evals/runner.ts";
import { skillLanes, type InstallPlan, type ProjectFingerprint, type Recommendation, type RegistrySkill, type SkillLane } from "../types.ts";
import { parseCliInvocation, renderCommandHelp, renderRootHelp } from "./commands.ts";
import { handleRunCliCommand } from "./runs.ts";
import { summarizeSetupRecommendations } from "./setup-recommendations.ts";
import { handleVisualEvalCommand } from "./visual-eval.ts";
import { handleTaskCliCommand } from "./task.ts";
import { handleReleaseCommand } from "./release.ts";

type FlagValue = string | boolean | undefined;
type Flags = Record<string, string | boolean>;
type CommandArgs = { command: string; positionals: string[]; flags: Flags; registryRoot: string };

const asString = (v: FlagValue, fallback: string) => (typeof v === "string" ? v : fallback);
const optString = (v: FlagValue) => (typeof v === "string" ? v : undefined);
const printJson = (v: unknown) => console.log(JSON.stringify(v, null, 2));
const hasHard = (findings: Array<{ gate?: string }>) => findings.some((f) => f.gate === "hard");
const printFindings = (findings: Array<{ severity: string; code: string; message: string }>) => {
  for (const f of findings) console.log(`[${f.severity}] ${f.code}: ${f.message}`);
};

const requiredFlag = (v: FlagValue, name: string) => {
  if (typeof v !== "string" || v.trim() === "") throw new Error(`${name} requires a path.`);
  return path.resolve(v);
};

const readBrief = (flags: Flags) => readJsonArtifact<DesignBrief>(requiredFlag(flags.brief, "--brief"));

const asSkillLane = (v: FlagValue): SkillLane | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === "string" && skillLanes.includes(v as SkillLane)) return v as SkillLane;
  throw new Error(`--lane must be one of ${skillLanes.join(", ")}.`);
};

const asPositiveInteger = (v: FlagValue, flagName: string): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === "string" && Number.isInteger(Number(v)) && Number(v) >= 1) return Number(v);
  throw new Error(`${flagName} must be a positive integer.`);
};

const asCapabilities = (v: FlagValue) => {
  if (v === undefined) return [];
  if (typeof v !== "string") throw new Error("--capabilities must be a comma-separated list of capability names.");
  const caps = v.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean);
  if (caps.length === 0) throw new Error("--capabilities must include at least one capability name.");
  return caps;
};

const runMode = () => {
  const candidates = [process.argv[1] ?? "", fileURLToPath(import.meta.url)];
  if (candidates.some((c) => c.includes(`${path.sep}src${path.sep}`))) return "source-run";
  if (candidates.some((c) => c.includes(`${path.sep}dist${path.sep}`))) return "compiled-binary";
  return "unknown";
};

const formatScoreBreakdown = ({ scoreBreakdown: b }: { scoreBreakdown: Record<string, number> }) =>
  `stack ${b.stackMatch.toFixed(3)}; intent ${b.userIntentMatch.toFixed(3)}; quality ${b.effectiveQualityScore.toFixed(3)} (editorial ${b.qualityScore.toFixed(3)}); security ${b.securityScore.toFixed(3)}; freshness ${b.freshnessScore.toFixed(3)}; compatibility ${b.compatibilityScore.toFixed(3)}; evaluation penalty ${b.evaluationPenalty.toFixed(3)}; lane adj ${b.laneAdjustment.toFixed(3)}; skill adj ${b.skillAdjustment.toFixed(3)}`;

const formatProjectPath = (projectRoot: string, filePath: string) => {
  const rel = path.relative(projectRoot, filePath);
  return rel && !rel.startsWith("..") ? rel : filePath;
};

const printPathList = (heading: string, projectRoot: string, files: string[]) =>
  console.log([heading, ...files.map((f) => `- ${formatProjectPath(projectRoot, f)}`)].join("\n"));

const formatSignalNames = (items: Array<{ name: string }>, empty = "none detected") => items.map((i) => i.name).join(", ") || empty;

const printDetectedSignals = (fp: ProjectFingerprint, bullet = "") => {
  console.log([
    `${bullet}Types: ${fp.projectTypes.map((t) => t.type).join(", ") || "unknown"}`,
    `${bullet}Languages: ${formatSignalNames(fp.languages, bullet ? "none detected" : "unknown")}`,
    `${bullet}Frameworks: ${formatSignalNames(fp.frameworks)}`,
    `${bullet}Styling: ${formatSignalNames(fp.styling)}`,
    `${bullet}Testing: ${formatSignalNames(fp.testing)}`,
    ...fp.warnings.map((w) => `Warning: ${w}`),
  ].join("\n"));
};

const withRawKeypress = async <T>(setup: (finish: (v: T) => void) => (input: string, key: readline.Key) => void): Promise<T> => {
  const { stdin } = process;
  const wasRaw = stdin.isRaw ?? false;
  const hadRawMode = typeof stdin.setRawMode === "function";
  readline.emitKeypressEvents(stdin);
  if (hadRawMode) stdin.setRawMode(true);
  stdin.resume();
  let onKeypress: (input: string, key: readline.Key) => void = () => undefined;
  try {
    return await new Promise<T>((resolve) => {
      let done = false;
      onKeypress = setup((v) => { if (!done) { done = true; resolve(v); } });
      stdin.on("keypress", onKeypress);
    });
  } finally {
    stdin.off("keypress", onKeypress);
    if (hadRawMode) stdin.setRawMode(wasRaw);
    if (!wasRaw) stdin.pause();
  }
};

const promptToggleList = async <T>(opts: {
  helperText: string; items: T[]; initialSelected: T[]; label: (item: T, index: number) => string; title: string;
}): Promise<{ cancelled: boolean; selected: T[] }> => {
  if (opts.items.length === 0) return { cancelled: false, selected: [] };
  const { stdout } = process;
  const selected = new Set(opts.items.flatMap((item, i) => (opts.initialSelected.includes(item) ? [i] : [])));
  let cursor = 0;
  let rendered = 0;
  const render = () => {
    if (rendered > 0) { readline.moveCursor(stdout, 0, -rendered); readline.clearScreenDown(stdout); }
    const lines = [
      opts.title, opts.helperText, "",
      ...opts.items.map((item, i) => `${i === cursor ? ">" : " "} [${selected.has(i) ? "x" : " "}] ${opts.label(item, i)}`),
      "", `Selected ${selected.size}/${opts.items.length}`,
    ];
    stdout.write(`${lines.join("\n")}\n`);
    rendered = lines.length;
  };
  return withRawKeypress((resolve) => {
    const finish = (res: { cancelled: boolean; selected: T[] }) => { stdout.write("\n"); resolve(res); };
    render();
    return (_input, key) => {
      if ((key.ctrl && key.name === "c") || key.name === "escape" || key.name === "q") return finish({ cancelled: true, selected: [] });
      if (key.name === "return" || key.name === "enter") return finish({ cancelled: false, selected: opts.items.filter((_i, idx) => selected.has(idx)) });
      if (key.name === "up" || key.name === "k") { cursor = Math.max(0, cursor - 1); render(); }
      else if (key.name === "down" || key.name === "j") { cursor = Math.min(opts.items.length - 1, cursor + 1); render(); }
      else if (key.name === "space") { selected.has(cursor) ? selected.delete(cursor) : selected.add(cursor); render(); }
      else if (key.name === "a") {
        if (selected.size === opts.items.length) selected.clear(); else opts.items.forEach((_i, idx) => selected.add(idx));
        render();
      }
    };
  });
};

const promptYesNo = async (message: string): Promise<boolean> => {
  process.stdout.write(`${message} (y/N) `);
  return withRawKeypress((resolve) => {
    const finish = (ok: boolean, out: string) => { process.stdout.write(`${out}\n`); resolve(ok); };
    return (_input, key) => {
      if (key.ctrl && key.name === "c") finish(false, "");
      else if (key.name === "return" || key.name === "enter" || key.name === "escape" || key.name === "n") finish(false, key.name === "n" ? "n" : "");
      else if (key.name === "y") finish(true, "y");
    };
  });
};

const parseSetupTargets = (targetFlag: FlagValue): SetupAgentType[] | undefined => {
  if (targetFlag === undefined) return undefined;
  if (typeof targetFlag !== "string" || targetFlag.trim() === "") throw new Error(`--target must be one of ${setupAgentTypes.join(", ")}.`);
  const parsed = targetFlag.split(",").map((t) => t.trim()).filter(Boolean);
  const invalid = parsed.filter((t) => !setupAgentTypes.includes(t as SetupAgentType));
  if (invalid.length > 0) throw new Error(`--target must be one or more of ${setupAgentTypes.join(", ")} (invalid: ${invalid.join(", ")}).`);
  return [...new Set(parsed)] as SetupAgentType[];
};

const handleSetup = async ({ positionals, flags, registryRoot }: CommandArgs) => {
  const autoConfirm = Boolean(flags.yes);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const userIntent = optString(flags.intent);
  if (!interactive && !autoConfirm) {
    console.error("skillranger setup requires an interactive terminal. Use `skillranger recommend ...` and `skillranger install ... --yes` for non-interactive usage.");
    process.exitCode = 1;
    return;
  }
  if (autoConfirm && !userIntent?.trim()) throw new Error("setup --yes requires --intent so SkillRanger can install one primary skill and compatible companions.");

  const projectRoot = path.resolve(positionals[0] ?? ".");
  const lane = asSkillLane(flags.lane);
  const limitPerLane = asPositiveInteger(flags["limit-per-lane"], "--limit-per-lane");
  const [fp, skills] = await Promise.all([scanProject(projectRoot), loadLocalRegistry(registryRoot)]);
  const explicitTargets = parseSetupTargets(flags.target);
  const detectedAgents = explicitTargets ?? (await detectInstalledAgents()).filter((t): t is SetupAgentType => setupAgentTypes.includes(t as SetupAgentType));
  const toggleHint = "Use Up/Down to move, Space to toggle, Enter to continue, q/Esc to cancel.";
  const targetSel = explicitTargets
    ? { cancelled: false, selected: explicitTargets }
    : interactive
      ? await promptToggleList({
          helperText: toggleHint, items: [...setupAgentTypes], title: "Install for which agents?",
          initialSelected: detectedAgents.length > 0 ? detectedAgents : (["claude-code", "codex", "opencode"] as SetupAgentType[]).filter((t) => setupAgentTypes.includes(t)),
          label: (t) => `${t}${detectedAgents.includes(t) ? "  detected" : ""}`,
        })
      : { cancelled: false, selected: detectedAgents };
  if (targetSel.cancelled) { console.log("Cancelled. No files were changed."); return; }
  if (targetSel.selected.length === 0) { console.log("No target agents selected. No files were changed."); return; }

  const targetAgents = targetSel.selected;
  const scope = flags.scope === "repo" || flags.scope === "user"
    ? flags.scope : interactive && await promptYesNo("Install globally for your user account?") ? "user" : "repo";
  const mode = flags.copy
    ? "copy" as const : interactive && !(await promptYesNo("Use symlinks instead of copies where possible?")) ? "copy" as const : "symlink" as const;

  const summary = summarizeSetupRecommendations(targetAgents.map((targetAgent) => ({
    targetAgent, recommendations: recommendSkills(fp, skills, { targetAgent, userIntent, lane, limitPerLane }),
  })));
  const { recommendations } = summary;

  console.log([
    "SkillRanger setup", `Project: ${projectRoot}`, `Targets: ${targetAgents.join(", ")}`, `Scope: ${scope}`, `Mode: ${mode}`,
    ...(summary.targetsWithoutRecommendations.length > 0 ? [`No matching compatible recommendations for: ${summary.targetsWithoutRecommendations.join(", ")}`] : []),
    "", "Detected:",
  ].join("\n"));
  printDetectedSignals(fp, "- ");
  if (!explicitTargets) console.log(`Detected agents: ${detectedAgents.length > 0 ? detectedAgents.join(", ") : "none"}`);
  console.log("");

  if (recommendations.length === 0) {
    const langs = formatSignalNames(fp.languages, "unknown");
    const types = fp.projectTypes.map((p) => p.type).join(", ") || "unknown";
    const domains = listDomainPacks().map((d) => d.manifest.id).join(", ") || "frontend";
    console.log(`No recommendations found for detected languages (${langs}) and project types (${types}). Available bundled domains: ${domains}. No files were changed.`);
    return;
  }

  const sel = autoConfirm
    ? { cancelled: false, selected: recommendations }
    : await promptToggleList({
        helperText: toggleHint, items: recommendations, initialSelected: recommendations, title: "Recommended skills:",
        label: (r: Recommendation) => `${r.skillId.padEnd(36)} ${(r.category ?? r.lane ?? "implementation").padEnd(18)} score ${r.score.toFixed(3)}  risk ${r.riskLevel}`,
      });
  if (sel.cancelled) { console.log("Cancelled. No files were changed."); return; }
  const selectedIds = sel.selected.map((r) => r.skillId);
  if (selectedIds.length === 0) { console.log("No skills selected. No files were changed."); return; }
  console.log([`Selected ${selectedIds.length} skills:`, ...selectedIds.map((id) => `- ${id}`)].join("\n"));

  const selectedSkills: Array<{ skill: RegistrySkill; targetAgents: SetupAgentType[] }> = [];
  const plans: InstallPlan[] = [];
  for (const skillId of selectedIds) {
    const skill = await findSkill(skillId, registryRoot);
    if (!skill) throw new Error(`Skill not found: ${skillId}`);
    const compatibleTargets = summary.targetsBySkillId.get(skillId) ?? [];
    selectedSkills.push({ skill, targetAgents: compatibleTargets });
    for (const targetAgent of compatibleTargets) plans.push(await getAdapter(targetAgent).planInstall(skill, { projectRoot, targetAgent, scope, dryRun: true, mode }));
  }
  const useAgentCtx = scope === "repo" && !flags["no-agent-context"];
  const agentCtxPlan = useAgentCtx ? await planSkillRangerAgentContext(projectRoot) : undefined;
  console.log("\nPlanned changes:");
  printPathList("Would write:", projectRoot, [...plans.flatMap((p) => p.writes), ...(agentCtxPlan?.changed ? [agentCtxPlan.path] : [])]);
  printPathList("Would update:", projectRoot, [...new Set(plans.flatMap((p) => p.lockfileUpdates))]);
  for (const w of plans.flatMap((p) => p.warnings)) console.log(`Warning: ${w}`);

  const reports = await Promise.all(selectedSkills.map(({ skill }) => auditSkill(skill)));
  console.log(["\nAudit summary:", ...reports.map((r) => `- ${r.skillId}: risk ${r.riskLevel}, ${r.findings.length} ${r.findings.length === 1 ? "finding" : "findings"}`)].join("\n"));

  if (!autoConfirm && !(await promptYesNo("Install selected skills into this project?"))) { console.log("Cancelled. No files were changed."); return; }

  console.log(`Installing ${selectedSkills.length} skills...`);
  const applied: InstallPlan[] = [];
  for (const { skill, targetAgents: targets } of selectedSkills) {
    for (const targetAgent of targets) {
      try {
        applied.push((await getAdapter(targetAgent).applyInstall(skill, { projectRoot, targetAgent, scope, dryRun: false, mode })).plan);
        console.log(`Installed ${skill.manifest.id} for ${targetAgent}`);
      } catch (error) {
        console.error(`Failed to install ${skill.manifest.id} for ${targetAgent}: ${error instanceof Error ? error.message : String(error)}`);
        if (applied.length > 0) console.error(`Partial install occurred. Inspect installed skills with: skillranger installed ${projectRoot}`);
        process.exitCode = 1;
        return;
      }
    }
  }
  const agentCtxRes = useAgentCtx ? await upsertSkillRangerAgentContext(projectRoot) : undefined;
  console.log("");
  printPathList("Wrote:", projectRoot, [...applied.flatMap((p) => p.writes), ...(agentCtxRes?.changed ? [agentCtxRes.path] : [])]);
  printPathList("Updated:", projectRoot, [...new Set(applied.flatMap((p) => p.lockfileUpdates))]);
  console.log(`Done. Installed ${applied.length} skills.`);
  if (process.stdout.isTTY && !process.env.CI) console.log("\nSkillRanger: https://github.com/Narek-Khachikyan/SkillRanger");
};

const handleEvalFrontend = async ({ flags }: CommandArgs) => {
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

const validateRegistryCmd = async ({ flags, registryRoot }: CommandArgs) => {
  const report = await validateLocalRegistry(registryRoot);
  if (flags.json) printJson(report); else console.log(`Registry valid: ${report.skills.length} skills`);
};

const auditRegistryCmd = async ({ flags, registryRoot }: CommandArgs) => {
  const validation = await validateLocalRegistry(registryRoot);
  const audits = await Promise.all((await loadLocalRegistry(registryRoot)).map((s) => auditSkill(s)));
  const failed = audits.filter((r) => r.riskLevel !== "low" || r.findings.length > 0);
  const report = { ok: failed.length === 0, validatedSkills: validation.skills.length, audits };
  if (flags.json) printJson(report);
  else console.log([`Registry audit: ${audits.length} skills, ${failed.length} failed`, ...failed.map((f) => `- ${f.skillId}: risk ${f.riskLevel}, findings ${f.findings.length}`)].join("\n"));
  if (!report.ok) throw new Error("Registry audit failed.");
};

const commands: Record<string, (args: CommandArgs) => Promise<void>> = {
  mcp: async () => { (await import("../mcp/server.ts")).startMcpServer(); },
  "domain:list": async ({ flags }) => {
    const domains = listDomainPacks().map(inspectDomainPack);
    if (flags.json) printJson({ domains }); else for (const d of domains) console.log(`${d.id}@${d.version}  ${d.displayName}`);
  },
  "domain:inspect": async ({ positionals, flags }) => {
    const domainId = positionals[0];
    if (!domainId) throw new Error("Missing domain id.");
    const domain = getDomainPack(domainId);
    if (!domain) throw new Error(`Domain not found: ${domainId}`);
    const r = inspectDomainPack(domain);
    if (flags.json) printJson(r);
    else console.log(`${r.displayName} (${r.id}) @ ${r.version}\nCapabilities: ${r.capabilities.join(", ")}\nSkills: ${r.ownership.map((o) => o.primarySkill).join(", ")}`);
  },
  "design:brief": async ({ positionals, flags }) => {
    const requiredStates = optString(flags.states)?.split(",").map((s) => s.trim()).filter(Boolean);
    if (flags.states !== undefined && (!requiredStates || requiredStates.length === 0)) throw new Error("--states requires at least one comma-separated UI state.");
    const brief = createDesignBriefScaffold(await scanProject(path.resolve(positionals[0] ?? ".")), {
      domain: optString(flags.domain), primaryUserOrActor: optString(flags.user), primaryTask: optString(flags.task),
      surfaceType: optString(flags.surface), primaryAction: optString(flags.action), requiredStates,
    });
    const outputPath = optString(flags.output) ? path.resolve(flags.output as string) : undefined;
    if (outputPath) { await mkdir(path.dirname(outputPath), { recursive: true }); await writeFile(outputPath, `${JSON.stringify(brief, null, 2)}\n`, "utf8"); }
    if (flags.json) printJson({ brief, ...(outputPath ? { outputPath } : {}) });
    else if (outputPath) console.log(`Design brief written to ${outputPath}`); else printJson(brief);
  },
  "design:recommend-recipe": async ({ flags }) => {
    const brief = await readBrief(flags);
    const findings = validateDesignBrief(brief);
    const ok = !hasHard(findings);
    const recommendations = ok ? recommendFrontendRecipe(brief, await loadFrontendRecipes()) : [];
    if (flags.json) printJson({ ok, findings, recommendations });
    else if (!ok) for (const f of findings.filter((e) => e.gate === "hard")) console.log(`${f.code}: ${f.message} ${f.remediation}`);
    else recommendations.forEach((r, i) => console.log(`${i + 1}. ${r.recipe.id}  score ${r.score.toFixed(3)}  ${r.reasons.join("; ")}`));
    if (!ok) process.exitCode = 1;
  },
  "design:observe": async ({ flags }) => {
    const brief = await readBrief(flags);
    const baseUrl = asString(flags["base-url"], "");
    if (!baseUrl) throw new Error("--base-url is required with design:observe.");
    const commandTemplate = asString(flags.command, "");
    if (!commandTemplate) throw new Error("--command is required with design:observe.");
    const outputPath = path.resolve(asString(flags.output, path.join(".design", "observations.json")));
    const plan = createBrowserObservationPlan({ brief, baseUrl, route: asString(flags.route, "/"), outputDir: path.dirname(outputPath) });
    const observations = await executeBrowserObservationPlan({ plan, commandTemplate, outputPath, projectRoot: path.resolve(asString(flags.project, ".")) });
    if (flags.json) printJson({ outputPath, plan, observations }); else console.log(`Browser observations written to ${outputPath}`);
  },
  "design:validate": async ({ flags }) => {
    const brief = await readBrief(flags);
    const direction = optString(flags.direction) ? await readJsonArtifact<DesignDirection>(path.resolve(flags.direction as string)) : undefined;
    const result = direction ? validateDesignResult({ workflowId: "frontend.design-generation", brief, direction, capabilities: [] }) : { findings: validateDesignBrief(brief) };
    const ok = !hasHard(result.findings);
    if (flags.json) printJson({ ok, ...result }); else printFindings(result.findings);
    if (!ok) process.exitCode = 1;
  },
  "design:validate-source": async ({ positionals, flags }) => {
    const files = asString(flags.files, "").split(",").map((f) => f.trim()).filter(Boolean);
    if (files.length === 0) throw new Error("--files is required with design:validate-source.");
    const findings = await validateFrontendSourceFiles(files, { projectRoot: path.resolve(positionals[0] ?? "."), semanticTokensPresent: Boolean(flags["semantic-tokens"]) });
    const ok = !hasHard(findings);
    if (flags.json) printJson({ ok, findings }); else printFindings(findings);
    if (!ok) process.exitCode = 1;
  },
  "design:verify": async ({ flags }) => {
    const brief = await readBrief(flags);
    const direction = await readJsonArtifact<DesignDirection>(requiredFlag(flags.direction, "--direction"));
    const obs: unknown = optString(flags.observations) ? await readJsonArtifact<unknown>(path.resolve(flags.observations as string)) : [];
    if (!Array.isArray(obs)) throw new Error("--observations must contain a JSON array of BrowserObservation objects. UiEvidenceBundle is consumed by verify_visual_result, not design:verify.");
    const result = validateDesignResult({
      workflowId: "frontend.design-generation", brief, direction, observations: obs as BrowserObservation[],
      capabilities: asCapabilities(flags.capabilities), iteration: asPositiveInteger(flags.iteration, "--iteration") ?? 0,
    });
    if (flags.json) printJson(result.report); else { console.log(`Outcome: ${result.report.outcome}`); printFindings(result.findings); }
    if (["failed", "blocked"].includes(result.report.outcome)) process.exitCode = 1;
  },
  "design:repair": async ({ flags }) => {
    const req = createRepairRequest(await readJsonArtifact<VerificationReport>(requiredFlag(flags.report, "--report")), asPositiveInteger(flags["max-iterations"], "--max-iterations") ?? 3);
    if (flags.json) printJson(req);
    else if (req.stopReason) console.log(`Repair stopped: ${req.stopReason}`);
    else for (const instruction of req.instructions) console.log(`- ${instruction}`);
  },
  "design:compile": async ({ flags }) => {
    const brief = await readBrief(flags);
    const direction = await readJsonArtifact<DesignDirection>(requiredFlag(flags.direction, "--direction"));
    const report = optString(flags.report) ? await readJsonArtifact<VerificationReport>(path.resolve(flags.report as string)) : undefined;
    const findings = [...validateDesignBrief(brief), ...validateDesignDirection(brief, direction)];
    if (hasHard(findings)) { if (flags.json) printJson({ ok: false, findings }); else printFindings(findings); process.exitCode = 1; return; }
    const result = await compileDesignFile({ brief, direction, report, outputPath: path.resolve(asString(flags.output, path.join(".design", "DESIGN.md"))) });
    if (flags.json) printJson({ outputPath: result.outputPath, bytes: result.bytes }); else console.log(`Design contract written to ${result.outputPath}`);
  },
  scan: async ({ positionals, flags }) => {
    const fp = await scanProject(path.resolve(positionals[0] ?? "."));
    if (flags.json) { printJson(fp); return; }
    console.log(`Project: ${fp.root}`);
    if (fp.packageManager) console.log(`Package manager: ${fp.packageManager.name} (${fp.packageManager.evidence.join(", ")})`);
    printDetectedSignals(fp);
  },
  recommend: async ({ positionals, flags, registryRoot }) => {
    const targetAgent = asString(flags.target, "codex");
    const [fp, skills] = await Promise.all([scanProject(path.resolve(positionals[0] ?? ".")), loadLocalRegistry(registryRoot)]);
    const recommendations = recommendSkills(fp, skills, {
      targetAgent, userIntent: optString(flags.intent), lane: asSkillLane(flags.lane),
      limitPerLane: asPositiveInteger(flags["limit-per-lane"], "--limit-per-lane"), hostCapabilities: asCapabilities(flags.capabilities),
    });
    if (flags.json) { printJson({ recommendations, recommendationGroups: groupRecommendationsByLane(recommendations) }); return; }
    if (recommendations.length === 0) {
      const langs = formatSignalNames(fp.languages, "unknown");
      const types = fp.projectTypes.map((p) => p.type).join(", ") || "unknown";
      const domains = listDomainPacks().map((d) => d.manifest.id).join("\n- ") || "frontend";
      console.log(`No compatible skills found.\n\nDetected:\n- Languages: ${langs}\n- Project types: ${types}\n\nBundled domains:\n- ${domains}\n\nNext:\n- continue without SkillRanger;\n- add an audited domain pack that supports this project.`);
      return;
    }
    console.log(`Recommendations for ${targetAgent}:`);
    for (const group of groupRecommendationsByLane(recommendations)) {
      console.log(`\n${group.lane}:`);
      group.recommendations.forEach((r, i) => {
        console.log(`${i + 1}. ${r.skillId}${r.category ? `  ${r.category}` : ""}  score ${r.score.toFixed(3)}  risk ${r.riskLevel}\n   ${r.reasons.join("; ")}`);
        if (r.verification.status !== "ready") console.log(`   verification: ${r.verification.status} (${r.verification.missingCapabilities.join(", ")} unavailable)`);
        if (flags.explain) console.log(`   score drivers: ${formatScoreBreakdown(r)}`);
      });
    }
  },
  setup: handleSetup,
  audit: async ({ positionals, flags, registryRoot }) => {
    const skillId = positionals[0];
    if (!skillId) throw new Error("Missing skill id.");
    const skill = await findSkill(skillId, registryRoot);
    if (!skill) throw new Error(`Skill not found: ${skillId}`);
    const r = await auditSkill(skill);
    if (flags.json) { printJson(r); return; }
    console.log(`${r.skillId}: risk ${r.riskLevel}, security ${r.securityScore}, ${r.checksum}`);
    if (r.findings.length === 0) console.log("No findings.");
    else for (const f of r.findings) console.log(`- [${f.severity}] ${f.code}${f.path ? ` (${f.path})` : ""}: ${f.message}`);
  },
  "validate:registry": validateRegistryCmd, "lint:skills": validateRegistryCmd,
  "audit:registry": auditRegistryCmd, "publish:check": auditRegistryCmd,
  "bundle:craft": async ({ flags }) => {
    const r = await bundleFrontendCraft();
    if (flags.json) printJson(r);
    else console.log([`Craft catalog bundled (${r.catalogIdentity.id}): ${r.files.length} files`, ...r.files.map((f) => `- ${f}`)].join("\n"));
  },
  "eval:frontend": handleEvalFrontend,
  install: async ({ positionals, flags, registryRoot }) => {
    const skillId = positionals[0];
    if (!skillId) throw new Error("Missing skill id.");
    const projectRoot = path.resolve(asString(flags.project, "."));
    const targetAgent = asString(flags.target, "codex");
    const scope = asString(flags.scope, "repo") as "repo" | "user";
    const dryRun = Boolean(flags["dry-run"]) || !flags.yes;
    const skill = await findSkill(skillId, registryRoot);
    if (!skill) throw new Error(`Skill not found: ${skillId}`);
    const adapter = getAdapter(targetAgent);
    const mode = flags.copy ? "copy" : "symlink";
    const plan = dryRun
      ? await adapter.planInstall(skill, { projectRoot, targetAgent, scope, dryRun, mode })
      : (await adapter.applyInstall(skill, { projectRoot, targetAgent, scope, dryRun: false, mode })).plan;
    if (flags.json) { printJson({ plan, nextStep: dryRun ? "Re-run with --yes to apply." : "Installed and locked." }); return; }
    console.log(`${dryRun ? `Install plan for ${plan.skillId}` : `Installed ${plan.skillId}`}\nTarget: ${plan.targetAgent}, scope ${plan.scope}`);
    printPathList(dryRun ? "Would write:" : "Wrote:", projectRoot, plan.writes);
    printPathList(dryRun ? "Would update:" : "Updated:", projectRoot, plan.lockfileUpdates);
    for (const w of plan.warnings) console.log(`Warning: ${w}`);
    if (dryRun) console.log("Next: re-run with --yes to apply.");
    else console.log(`Use: start or reload ${plan.targetAgent} in this repo; the skill is available at ${plan.writes[0] ? path.dirname(formatProjectPath(projectRoot, plan.writes[0])) : ".agents/skills"}.`);
  },
  verify: async ({ positionals, flags, registryRoot }) => {
    const projectRoot = path.resolve(asString(flags.project, positionals[0] ?? "."));
    const r = await verifyInstalledSkills({ projectRoot, registryRoot, skillId: optString(flags.skill), targetAgent: optString(flags.target) });
    if (flags.json) { printJson(r); if (!r.verified) process.exitCode = 1; return; }
    if (r.entries.length === 0) { console.log(`No matching installed skills to verify in ${projectRoot}.`); return; }
    for (const e of r.entries) console.log(`${e.skillId}\nTarget: ${e.targetAgent}\nStatus: ${e.status}${e.reason ? `\nReason: ${e.reason}` : ""}\n`);
    if (!r.verified) process.exitCode = 1;
  },
  uninstall: async ({ positionals, flags, registryRoot }) => {
    const skillId = positionals[0] ?? asString(flags.skill, "");
    if (!skillId) throw new Error("Missing skill id for uninstall.");
    const projectRoot = path.resolve(asString(flags.project, "."));
    const targetAgent = optString(flags.target);
    const scope = asString(flags.scope, "repo") as "repo" | "user";
    const dryRun = !flags.yes;
    const r = dryRun
      ? { plan: await planUninstall({ projectRoot, skillId, targetAgent, scope, dryRun: true, registryRoot }), applied: false }
      : await applyUninstall({ projectRoot, skillId, targetAgent, scope, dryRun: false, registryRoot });
    if (flags.json) { printJson({ ...r, nextStep: dryRun ? "Re-run with --yes to apply uninstall." : "Uninstalled successfully." }); return; }
    if (r.plan.warnings.some((w) => w.includes("is not installed"))) { console.log(`Skill ${skillId} is not installed.`); return; }
    if (dryRun) console.log(["Would remove:", ...r.plan.wouldRemove.map((i) => `- ${i}`), "Would update:", ...r.plan.wouldUpdate.map((i) => `- ${i}`)].join("\n"));
    else console.log(`Uninstalled ${skillId} successfully.`);
  },
  installed: async ({ positionals, flags, registryRoot }) => {
    const projectRoot = path.resolve(asString(flags.project, positionals[0] ?? "."));
    const lockfile = await readLockfile(projectRoot);
    const verification = flags.verify ? await verifyInstalledSkills({ projectRoot, registryRoot }) : undefined;
    if (flags.json) { printJson({ projectRoot, installed: lockfile.installed, ...(verification ? { verification } : {}) }); return; }
    console.log(`Installed skills for ${projectRoot}:`);
    if (lockfile.installed.length === 0) { console.log("No skills installed."); return; }
    const vMap = verification ? new Map(verification.entries.map((v) => [`${v.skillId}:${v.targetAgent}:${v.scope}`, v])) : undefined;
    for (const e of lockfile.installed) {
      const v = vMap?.get(`${e.skillId}:${e.targetAgent}:${e.scope}`);
      console.log(`- ${e.skillId}@${e.version} -> ${e.installedPath} (${e.targetAgent}, ${e.scope})${v ? ` [${v.status}]` : ""}`);
    }
  },
  doctor: async ({ registryRoot }) => {
    const skills = await loadLocalRegistry(registryRoot);
    console.log(`Registry skills: ${skills.length}\nNode: ${process.version}\nRun mode: ${runMode()}\nPackage root: ${packageRoot}\nRegistry root: ${registryRoot}\nAdapters: codex, claude-code, opencode, cursor, gemini-cli, generic-agent-skills, universal`);
  },
};

const run = async () => {
  const invocation = parseCliInvocation(process.argv.slice(2));
  if (invocation.kind === "help") { console.log(invocation.command ? renderCommandHelp(invocation.command) : renderRootHelp()); return; }
  if (invocation.kind === "version") {
    const pkg = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8")) as { version?: unknown };
    if (typeof pkg.version !== "string" || pkg.version.trim() === "") throw new Error("Package version is missing from package.json.");
    console.log(pkg.version);
    return;
  }
  const args: CommandArgs = { ...invocation, registryRoot: defaultRegistryRoot };
  if (await handleVisualEvalCommand(args) || await handleReleaseCommand(args) || await handleTaskCliCommand(args) || await handleRunCliCommand(args)) return;
  const handler = commands[args.command];
  if (!handler) throw new Error(`Unknown command: ${args.command}`);
  await handler(args);
};

run().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });

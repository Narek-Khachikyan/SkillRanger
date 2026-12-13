import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { FRONTEND_COMPARISON_BASELINES, sameEvalIdentityValue } from "./identity.ts";
import { parseCommandTemplate, runProcess, substituteCommandPlaceholders } from "./process.ts";
import type { FrontendEvalSuite, FrontendTaskAssertion, FrontendTaskEvidence, FrontendTaskRunParameters } from "./frontend.ts";

export type BaselineKind = typeof FRONTEND_COMPARISON_BASELINES[number];
export const BASELINE_KINDS: readonly BaselineKind[] = FRONTEND_COMPARISON_BASELINES;
export type BaselineConfig = {
  kind: BaselineKind; skillId?: string; skillVersion?: string; skillChecksum?: string;
  model?: string; fixture?: string; parameters?: FrontendTaskRunParameters; context?: unknown;
  capabilities?: string[]; timeoutMs?: number;
};
export type BaselineConfigMap = Partial<Record<BaselineKind, BaselineConfig>>;
export type RunPlanEntry = {
  taskId: string; bandId: string; prompt: string; baselineKind: BaselineKind;
  assertions: FrontendTaskAssertion[]; repetition?: number;
};
export type RunPlan = { suiteName: string; repetitions: number; skillSlice?: string; entries: RunPlanEntry[] };
export type GenerateRunPlanOptions = { baselines: BaselineKind[]; filter?: string[]; repetitions?: number; skillSlice?: string };
export type ExecuteRunPlanOptions = {
  plan: RunPlan; commandTemplate: string; outputDir: string; projectRoot?: string;
  dryRun?: boolean; resume?: boolean; baselinesConfig: BaselineConfigMap; timeoutPerRunMs?: number; quiet?: boolean;
};

const safeSegment = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;
const identityFields = ["model", "fixture", "repetition", "parameters", "prompt", "context", "capabilities", "timeoutMs", "assertions"] as const;

const assertSafeSegment = (value: string, label: string) => {
  if (!safeSegment.test(value) || value === "." || value === "..") throw new Error(`${label} must be a safe path segment: ${value}`);
};

const requiredArtifactsFor = (entry: RunPlanEntry) => [
  ...new Set(entry.assertions.flatMap((a) => (typeof a === "string" ? [] : a.requiredArtifacts ?? []))),
];

const runIdentityFor = (entry: RunPlanEntry, meta: BaselineConfig, timeoutPerRunMs: number | undefined) => ({
  model: meta.model ?? "(none)", fixture: meta.fixture ?? "(none)", repetition: entry.repetition ?? 1,
  parameters: meta.parameters ?? {}, prompt: entry.prompt, context: meta.context ?? "",
  capabilities: [...new Set(meta.capabilities ?? [])].sort(), timeoutMs: meta.timeoutMs ?? timeoutPerRunMs ?? 0,
  assertions: entry.assertions.map((a) => (typeof a === "string" ? a : a.text)).sort(),
});

const buildRunRecord = (
  entry: RunPlanEntry, runId: string, meta: BaselineConfig, identity: ReturnType<typeof runIdentityFor>,
  command: string, exec: { durationMs?: number; exitCode?: number | null; signal?: string | null; artifacts?: FrontendTaskEvidence["runs"][number]["artifacts"] } = {},
): FrontendTaskEvidence["runs"][number] => ({
  runId, taskId: entry.taskId, baseline: entry.baselineKind, repetition: identity.repetition,
  skillId: meta.skillId ?? "(none)", skillVersion: meta.skillVersion ?? "(none)", skillChecksum: meta.skillChecksum ?? "(none)",
  model: identity.model, fixture: identity.fixture, parameters: identity.parameters, prompt: identity.prompt,
  context: identity.context, capabilities: identity.capabilities, timeoutMs: identity.timeoutMs, command,
  durationMs: exec.durationMs ?? 0, exitCode: exec.exitCode ?? null, signal: exec.signal ?? null,
  operationalEvidence: "incomplete", expectedArtifacts: requiredArtifactsFor(entry), artifacts: exec.artifacts ?? [],
  assertions: entry.assertions.map((a) => ({ text: typeof a === "string" ? a : a.text, status: "not-assessed" as const })),
});

export const generateRunPlan = (suite: FrontendEvalSuite, options: GenerateRunPlanOptions): RunPlan => {
  const { baselines, filter } = options;
  if (baselines.length === 0) throw new Error("run plan requires at least one baseline");
  if (new Set(baselines).size !== baselines.length) throw new Error("run plan baseline values must be unique");
  const repetitions = options.repetitions ?? 1;
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error("repetitions must be a positive integer");
  const slice = options.skillSlice
    ? suite.skillSlices?.find((c) => c.id === options.skillSlice || c.skillId === options.skillSlice)
    : undefined;
  if (options.skillSlice && !slice) throw new Error(`Skill slice not found: ${options.skillSlice}`);
  const sliceTaskIds = slice ? new Set(slice.taskIds) : undefined;
  const entries: RunPlanEntry[] = [];

  for (const band of suite.taskBands ?? []) for (const task of band.seedTasks ?? []) {
    if (sliceTaskIds && !sliceTaskIds.has(task.id)) continue;
    if (filter && filter.length > 0 && !filter.some((f) => task.id === f || task.id.includes(f))) continue;
    for (const baselineKind of baselines) for (let repetition = 1; repetition <= repetitions; repetition += 1) {
      entries.push({ taskId: task.id, bandId: band.id, prompt: task.prompt, baselineKind, assertions: task.assertions, ...(repetitions > 1 ? { repetition } : {}) });
    }
  }
  return { suiteName: suite.name, repetitions, ...(slice ? { skillSlice: slice.id } : {}), entries };
};

export const printRunPlan = (plan: RunPlan, baselineMeta: BaselineConfigMap): void => {
  const grouped = new Map<string, RunPlanEntry[]>();
  for (const e of plan.entries) {
    const key = `${e.bandId} / ${e.taskId}`;
    const list = grouped.get(key);
    if (list) list.push(e); else grouped.set(key, [e]);
  }
  console.log(`Suite: ${plan.suiteName}\nTotal runs: ${plan.entries.length}\nUnique tasks: ${grouped.size}\n`);
  for (const [taskLabel, entries] of grouped) {
    console.log(`  ${taskLabel}`);
    for (const e of entries) {
      const m = baselineMeta[e.baselineKind];
      console.log(
        `    baseline=${e.baselineKind}${m?.skillId ? ` skill=${m.skillId}` : ""}` +
        `${e.repetition ? ` repetition=${e.repetition}` : ""}${m?.model ? ` model=${m.model}` : ""}${m?.fixture ? ` fixture=${m.fixture}` : ""}`,
      );
    }
  }
  console.log("");
};

export const executeRunPlan = async (options: ExecuteRunPlanOptions): Promise<FrontendTaskEvidence> => {
  const { plan, commandTemplate, outputDir, projectRoot, dryRun, resume, baselinesConfig, timeoutPerRunMs, quiet } = options;
  const templateArgs = parseCommandTemplate(commandTemplate);
  if (templateArgs.length === 0) throw new Error("Command template must include an executable.");
  for (const e of plan.entries) { assertSafeSegment(e.taskId, "Task id"); assertSafeSegment(e.baselineKind, "Baseline"); }

  const resolvedOutputDir = path.resolve(outputDir);
  const runs: FrontendTaskEvidence["runs"] = [];

  for (const entry of plan.entries) {
    const runDir = path.resolve(outputDir, entry.taskId, entry.baselineKind, ...(entry.repetition ? [`rep-${entry.repetition}`] : []));
    if (!runDir.startsWith(`${resolvedOutputDir}${path.sep}`)) throw new Error(`Run output escapes output directory: ${runDir}`);
    const stdoutPath = path.join(runDir, "stdout.log");
    const stderrPath = path.join(runDir, "stderr.log");
    const logArtifacts = [{ name: "stdout", path: stdoutPath }, { name: "stderr", path: stderrPath }];
    const meta = baselinesConfig[entry.baselineKind] ?? { kind: entry.baselineKind };
    const identity = runIdentityFor(entry, meta, timeoutPerRunMs);
    const runId = `${entry.taskId}-${entry.baselineKind}${entry.repetition ? `-rep-${entry.repetition}` : ""}`;
    const substituted = substituteCommandPlaceholders(templateArgs, {
      taskId: entry.taskId, baseline: entry.baselineKind, prompt: entry.prompt,
      bandId: entry.bandId, repetition: String(entry.repetition ?? 1), outputDir: runDir,
    });
    const cmdLine = substituted.join(" ");

    if (resume && !dryRun) {
      const existing = await readFile(path.join(runDir, "task-meta.json"), "utf8").then((t) => JSON.parse(t) as Record<string, unknown>).catch(() => null);
      if (existing !== null) {
        for (const f of identityFields) if (!sameEvalIdentityValue(existing[f], identity[f])) throw new Error(`Cannot resume ${runId}: persisted ${f} does not match the requested run identity.`);
        runs.push(buildRunRecord(entry, runId, meta, identity, cmdLine, {
          durationMs: typeof existing.durationMs === "number" ? existing.durationMs : 0,
          exitCode: typeof existing.exitCode === "number" ? existing.exitCode : null,
          signal: typeof existing.signal === "string" ? existing.signal : null,
          artifacts: logArtifacts,
        }));
        continue;
      }
    }
    if (dryRun) { if (!quiet) console.log(`[dry-run] ${entry.taskId} / ${entry.baselineKind}: ${cmdLine}`); runs.push(buildRunRecord(entry, runId, meta, identity, cmdLine)); continue; }

    await mkdir(runDir, { recursive: true });
    const [cmd, ...args] = substituted;
    const result = await runProcess(cmd, args, { cwd: projectRoot, timeoutMs: identity.timeoutMs > 0 ? identity.timeoutMs : undefined });
    await Promise.all([
      writeFile(stdoutPath, result.stdout), writeFile(stderrPath, result.stderr),
      writeFile(path.join(runDir, "task-meta.json"), JSON.stringify({ ...identity, exitCode: result.exitCode, signal: result.signal, durationMs: result.durationMs, expectedArtifacts: requiredArtifactsFor(entry) }, null, 2)),
    ]);
    runs.push(buildRunRecord(entry, runId, meta, identity, cmdLine, { durationMs: result.durationMs, exitCode: result.exitCode, signal: result.signal, artifacts: logArtifacts }));
  }

  return {
    schemaVersion: "1.0", suiteName: plan.suiteName,
    baselines: [...new Set(plan.entries.map((e) => e.baselineKind))],
    ...(plan.repetitions > 1 ? { repetitions: plan.repetitions } : {}),
    ...(plan.skillSlice ? { skillSlice: plan.skillSlice } : {}),
    runs,
  };
};

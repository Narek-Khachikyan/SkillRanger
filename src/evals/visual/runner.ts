import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { packageRoot } from "../../paths.ts";
import { parseCommandTemplate, runProcess, substituteCommandPlaceholders } from "../process.ts";
import { contained, exactKeys, isCompleteVisualOperationalEvidence, isRecord, renderedExtension, safeRelativePath } from "./operational.ts";
import type { VisualBenchmarkPlan, VisualBenchmarkPlanEntry, VisualBenchmarkRunResult, VisualBenchmarkSuite, VisualCapabilityCandidate, VisualOperationalEvidence } from "./types.ts";

const candidateIds = ["weak", "medium", "strong"] as const;
const arms = ["without-skillranger", "with-skillranger"] as const;
const repetitions = [1, 2] as const;
const entryKeys = ["runId", "briefId", "recipeId", "capabilityCandidateId", "modelId", "commandProfile", "arm", "repetition", "prompt", "fixture", "route"];
const resultKeys = [...entryKeys, "benchmarkVersion", "skillRangerVersion", "skillRangerChecksum", "workspacePath", "resultPath", "dryRun", "exitCode", "signal", "durationMs", "stdoutPath", "stderrPath", "artifactPaths", "operationalEvidence", "hardGateFailed", "criticalFindings", "repairIterations", "verificationOutcome", "completionClaimed"];
const planKeys = ["schemaVersion", "benchmarkVersion", "skillRangerVersion", "skillRangerChecksum", "entries"];
const profileDigestRe = /^sha256:[a-f0-9]{64}$/;
const safeRunId = /^[a-z0-9][a-z0-9._-]{2,255}$/;
const rootExclusions = new Set(["workspace", "run-result.json", "run-metadata.json", "stdout.txt", "stderr.txt", "artifact-manifest.json"]);

const canonicalRunId = (e: Pick<VisualBenchmarkPlanEntry, "briefId" | "capabilityCandidateId" | "arm" | "repetition">) => `${e.briefId}--${e.capabilityCandidateId}--${e.arm}--r${e.repetition}`;
const withDigestKey = (v: Record<string, unknown>, keys: string[]) => (Object.hasOwn(v, "commandProfileDigest") ? [...keys, "commandProfileDigest"] : keys);
const checkDigest = (v: unknown, label: string) => { if (typeof v !== "string" || !profileDigestRe.test(v)) throw new Error(`${label} must be a sha256 digest`); };
const assertRegularFile = async (filePath: string, message: string) => {
  const info = await lstat(filePath).catch(() => undefined);
  if (!info?.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(message);
};

export const validateVisualCandidates = (value: unknown): VisualCapabilityCandidate[] => {
  if (!Array.isArray(value) || value.length !== 3) throw new Error("visual benchmark candidates must contain exactly three records");
  const candidates = value.map((c, i) => {
    if (!isRecord(c) || !exactKeys(c, withDigestKey(c, ["id", "modelId", "commandProfile"]))) throw new Error(`visual benchmark candidate ${i} has invalid keys`);
    const { id, modelId, commandProfile } = c;
    if (!candidateIds.includes(id as typeof candidateIds[number])) throw new Error(`invalid visual benchmark candidate id: ${String(id)}`);
    if (typeof modelId !== "string" || !/^[^\s/@]+\/[^\s@]+@[^\s@]+$/.test(modelId)) throw new Error(`candidate ${String(id)} modelId must be an exact pinned provider/model@version identity`);
    if (!safeRelativePath(commandProfile) || !commandProfile.trim()) throw new Error(`candidate ${String(id)} commandProfile must be a safe non-empty relative path`);
    if (Object.hasOwn(c, "commandProfileDigest")) checkDigest(c.commandProfileDigest, `candidate ${String(id)} commandProfileDigest`);
    return { id, modelId, commandProfile, ...(typeof c.commandProfileDigest === "string" ? { commandProfileDigest: c.commandProfileDigest } : {}) } as VisualCapabilityCandidate;
  });
  for (const id of candidateIds) if (candidates.filter((c) => c.id === id).length !== 1) throw new Error("visual benchmark candidates must contain weak, medium, and strong exactly once");
  return candidates;
};

export const bindVisualCandidateProfileDigests = async (candidates: VisualCapabilityCandidate[], root: string): Promise<VisualCapabilityCandidate[]> =>
  Promise.all(validateVisualCandidates(candidates).map(async (c) => {
    try { return { ...c, commandProfileDigest: `sha256:${createHash("sha256").update(await readFile(path.resolve(root, c.commandProfile))).digest("hex")}` }; }
    catch { return c; }
  }));

export const generateVisualBenchmarkPlan = (input: { suite: VisualBenchmarkSuite; candidates: VisualCapabilityCandidate[] }): VisualBenchmarkPlan => {
  const byId = new Map(validateVisualCandidates(input.candidates).map((c) => [c.id, c]));
  const entries: VisualBenchmarkPlanEntry[] = [];
  for (const brief of input.suite.briefs) for (const id of candidateIds) for (const arm of arms) for (const repetition of repetitions) {
    const c = byId.get(id)!;
    entries.push({
      runId: `${brief.id}--${id}--${arm}--r${repetition}`, briefId: brief.id, recipeId: brief.recipeId, capabilityCandidateId: id,
      modelId: c.modelId, commandProfile: c.commandProfile, ...(c.commandProfileDigest ? { commandProfileDigest: c.commandProfileDigest } : {}),
      arm, repetition, prompt: brief.prompt, fixture: brief.fixture, route: brief.route,
    });
  }
  const plan: VisualBenchmarkPlan = { schemaVersion: "1.0", benchmarkVersion: input.suite.version, skillRangerVersion: input.suite.skillRangerVersion, skillRangerChecksum: input.suite.skillRangerChecksum, entries };
  validateVisualBenchmarkPlan(plan);
  return plan;
};

const validateEntry = (entry: unknown, i: number): VisualBenchmarkPlanEntry => {
  if (!isRecord(entry) || !exactKeys(entry, withDigestKey(entry, entryKeys))) throw new Error(`visual benchmark plan entry ${i} has invalid keys`);
  for (const k of ["runId", "briefId", "recipeId", "modelId", "commandProfile", "prompt", "fixture", "route"] as const) if (typeof entry[k] !== "string" || !(entry[k] as string).length) throw new Error(`visual benchmark plan entry ${i}.${k} must be non-empty`);
  if (Object.hasOwn(entry, "commandProfileDigest")) checkDigest(entry.commandProfileDigest, `visual benchmark plan entry ${i}.commandProfileDigest`);
  if (!candidateIds.includes(entry.capabilityCandidateId as typeof candidateIds[number]) || !arms.includes(entry.arm as typeof arms[number]) || !repetitions.includes(entry.repetition as 1 | 2)) throw new Error(`visual benchmark plan entry ${i} has an invalid matrix cell`);
  const typed = entry as unknown as VisualBenchmarkPlanEntry;
  if (!safeRunId.test(typed.runId) || typed.runId !== canonicalRunId(typed) || path.isAbsolute(typed.runId) || typed.runId.includes("..")) throw new Error(`visual benchmark plan entry ${i} has invalid canonical runId`);
  validateVisualCandidates(candidateIds.map((id) => (id === typed.capabilityCandidateId ? { id, modelId: typed.modelId, commandProfile: typed.commandProfile } : { id, modelId: `validation/${id}@pinned`, commandProfile: `${id}.json` })));
  return typed;
};

const validatePlanShape: (value: unknown, requireFrozen: boolean) => asserts value is VisualBenchmarkPlan = (value, requireFrozen) => {
  if (!isRecord(value) || !exactKeys(value, planKeys) || value.schemaVersion !== "1.0" || typeof value.benchmarkVersion !== "string" || !value.benchmarkVersion || typeof value.skillRangerVersion !== "string" || !value.skillRangerVersion || typeof value.skillRangerChecksum !== "string" || !value.skillRangerChecksum || !Array.isArray(value.entries)) throw new Error("invalid visual benchmark plan contract");
  const entries = value.entries.map(validateEntry);
  if (new Set(entries.map((e) => e.runId)).size !== entries.length) throw new Error("visual benchmark plan contains duplicate run ids");
  const cells = new Set(entries.map((e) => `${e.briefId}\0${e.capabilityCandidateId}\0${e.arm}\0${e.repetition}`));
  if (cells.size !== entries.length) throw new Error("visual benchmark plan contains duplicate matrix cells");
  const candCfg = new Map<string, string>(), briefCfg = new Map<string, string>();
  for (const e of entries) {
    const c = `${e.modelId}\0${e.commandProfile}`, b = `${e.recipeId}\0${e.prompt}\0${e.fixture}\0${e.route}`;
    if (candCfg.has(e.capabilityCandidateId) && candCfg.get(e.capabilityCandidateId) !== c) throw new Error("visual benchmark plan candidate identity changed between slots");
    if (briefCfg.has(e.briefId) && briefCfg.get(e.briefId) !== b) throw new Error("visual benchmark plan brief identity changed between slots");
    candCfg.set(e.capabilityCandidateId, c); briefCfg.set(e.briefId, b);
  }
  if (requireFrozen) {
    if (entries.length !== 96 || briefCfg.size !== 8 || new Set(entries.map((e) => e.recipeId)).size !== 8 || candCfg.size !== 3) throw new Error("visual benchmark execution requires the frozen 96-slot matrix");
    for (const bid of briefCfg.keys()) for (const cid of candidateIds) for (const arm of arms) for (const rep of repetitions) if (!cells.has(`${bid}\0${cid}\0${arm}\0${rep}`)) throw new Error("visual benchmark plan is missing a frozen matrix cell");
  }
};
export const validateVisualBenchmarkPlan: (value: unknown) => asserts value is VisualBenchmarkPlan = (value) => validatePlanShape(value, true);

export const atomicJson = async (filePath: string, value: unknown) => {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  await rename(tmp, filePath);
};

const walkRenderedEvidence = async (root: string, dir = root): Promise<string[]> => {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (dir === root && rootExclusions.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) throw new Error(`benchmark artifact must not be a symlink: ${full}`);
    if (e.isDirectory()) out.push(...await walkRenderedEvidence(root, full));
    else if (e.isFile() && renderedExtension.test(e.name)) out.push(full);
  }
  return out;
};

const validateRegularContainedFile = async (root: string, candidate: string, allowJson = false) => {
  const lexical = path.resolve(candidate);
  if (!contained(path.resolve(root), lexical)) throw new Error(`benchmark artifact escaped run directory: ${candidate}`);
  await assertRegularFile(lexical, `benchmark artifact must be a non-empty regular file: ${candidate}`);
  const [cRoot, cFile] = await Promise.all([realpath(root), realpath(lexical)]);
  if (!contained(cRoot, cFile)) throw new Error(`benchmark artifact escaped run directory: ${candidate}`);
  if (!renderedExtension.test(lexical) && !(allowJson && /\.json$/i.test(lexical))) throw new Error(`unsupported benchmark artifact type: ${candidate}`);
};

const collectArtifacts = async (runDir: string): Promise<string[]> => {
  const manifestPath = path.join(runDir, "artifact-manifest.json");
  let candidates: string[];
  if (await stat(manifestPath).catch(() => undefined)) {
    const raw: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!isRecord(raw) || !exactKeys(raw, ["schemaVersion", "artifacts"]) || raw.schemaVersion !== "1.0" || !Array.isArray(raw.artifacts) || !raw.artifacts.every(safeRelativePath)) throw new Error("invalid benchmark artifact manifest");
    candidates = raw.artifacts.map((item) => path.resolve(runDir, item));
  } else candidates = await walkRenderedEvidence(runDir);
  const unique = [...new Set(candidates)].sort();
  for (const c of unique) await validateRegularContainedFile(runDir, c, true);
  return unique;
};

type OperationalMetadata = { schemaVersion: "1.0" } & VisualOperationalEvidence;
const loadOperationalMetadata = async (runDir: string): Promise<OperationalMetadata | undefined> => {
  const file = path.join(runDir, "run-metadata.json");
  if (!(await stat(file).catch(() => undefined))) return undefined;
  await validateRegularContainedFile(runDir, file, true);
  const v: unknown = JSON.parse(await readFile(file, "utf8"));
  if (!isRecord(v) || !exactKeys(v, ["schemaVersion", "hardGateFailed", "criticalFindings", "repairIterations", "verificationOutcome", "completionClaimed"]) || v.schemaVersion !== "1.0" || !isCompleteVisualOperationalEvidence(v)) throw new Error("invalid benchmark run-metadata.json");
  return v as OperationalMetadata;
};

const assertPersistedResult = async (value: unknown, entry: VisualBenchmarkPlanEntry, plan: VisualBenchmarkPlan, runDir: string): Promise<VisualBenchmarkRunResult> => {
  const tag = `stale benchmark run ${entry.runId}`;
  if (!isRecord(value) || !exactKeys(value, withDigestKey(value, resultKeys))) throw new Error(`${tag}: invalid result contract`);
  const r = value as unknown as VisualBenchmarkRunResult;
  for (const k of withDigestKey(entry, entryKeys) as Array<keyof VisualBenchmarkPlanEntry>) if (r[k] !== entry[k]) throw new Error(tag);
  if (r.benchmarkVersion !== plan.benchmarkVersion || r.skillRangerVersion !== plan.skillRangerVersion || r.skillRangerChecksum !== plan.skillRangerChecksum || r.dryRun !== false || !Number.isFinite(r.durationMs) || r.durationMs < 0 || !(r.exitCode === null || Number.isInteger(r.exitCode)) || !(r.signal === null || typeof r.signal === "string")) throw new Error(`${tag}: invalid provenance`);
  if (path.resolve(r.workspacePath) !== path.resolve(path.join(runDir, "workspace")) || path.resolve(r.resultPath) !== path.resolve(path.join(runDir, "run-result.json")) || r.stdoutPath !== path.join(runDir, "stdout.txt") || r.stderrPath !== path.join(runDir, "stderr.txt")) throw new Error(`${tag}: invalid paths`);
  if (!Array.isArray(r.artifactPaths) || new Set(r.artifactPaths).size !== r.artifactPaths.length || !r.artifactPaths.includes(r.stdoutPath) || !r.artifactPaths.includes(r.stderrPath)) throw new Error(`${tag}: invalid artifact manifest`);
  const canonicalRun = await realpath(runDir);
  for (const a of r.artifactPaths) {
    if (typeof a !== "string") throw new Error(`${tag}: invalid artifact path`);
    await assertRegularFile(a, `${tag}: invalid artifact`);
    if (!contained(canonicalRun, await realpath(a))) throw new Error(`${tag}: artifact escaped run directory`);
  }
  const expectedEv = await collectArtifacts(runDir), recordedEv = r.artifactPaths.filter((a) => a !== r.stdoutPath && a !== r.stderrPath);
  if (expectedEv.length !== recordedEv.length || expectedEv.some((a, i) => a !== recordedEv[i])) throw new Error(`${tag}: artifact manifest mismatch`);
  const complete = r.operationalEvidence === "complete";
  if (!complete && r.operationalEvidence !== "incomplete") throw new Error(`${tag}: invalid operational evidence status`);
  if (complete !== isCompleteVisualOperationalEvidence(r)) throw new Error(`${tag}: invalid operational evidence`);
  if (!complete && [r.hardGateFailed, r.criticalFindings, r.repairIterations, r.verificationOutcome, r.completionClaimed].some((x) => x !== null)) throw new Error(`${tag}: incomplete operational evidence must use null fields`);
  const meta = await loadOperationalMetadata(runDir);
  if (complete !== Boolean(meta) || (meta && (meta.hardGateFailed !== r.hardGateFailed || meta.criticalFindings !== r.criticalFindings || meta.repairIterations !== r.repairIterations || meta.verificationOutcome !== r.verificationOutcome || meta.completionClaimed !== r.completionClaimed))) throw new Error(`${tag}: operational metadata mismatch`);
  return r;
};

const execute = async (input: { plan: VisualBenchmarkPlan; commandTemplate: string; outputDir: string; projectRoot?: string; dryRun?: boolean; resume?: boolean; timeoutPerRunMs?: number }, frozen: boolean) => {
  validatePlanShape(input.plan, frozen);
  const outputDir = path.resolve(input.outputDir), projectRoot = path.resolve(input.projectRoot ?? packageRoot), template = parseCommandTemplate(input.commandTemplate);
  if (!template.length) throw new Error("Command template must include an executable.");
  await mkdir(path.join(outputDir, "runs"), { recursive: true });
  const canonicalOutput = await realpath(outputDir), runs: VisualBenchmarkRunResult[] = [];
  for (const entry of input.plan.entries) {
    const runDir = path.join(outputDir, "runs", entry.runId), workspacePath = path.join(runDir, "workspace"), resultPath = path.join(runDir, "run-result.json");
    if (!contained(outputDir, runDir)) throw new Error(`benchmark run escaped output directory: ${entry.runId}`);
    if (input.resume && await stat(resultPath).catch(() => undefined)) { runs.push(await assertPersistedResult(JSON.parse(await readFile(resultPath, "utf8")), entry, input.plan, runDir)); continue; }
    const base = {
      ...entry, benchmarkVersion: input.plan.benchmarkVersion, skillRangerVersion: input.plan.skillRangerVersion, skillRangerChecksum: input.plan.skillRangerChecksum,
      workspacePath, resultPath, dryRun: Boolean(input.dryRun), artifactPaths: [] as string[], operationalEvidence: "incomplete" as const,
      hardGateFailed: null, criticalFindings: null, repairIterations: null, verificationOutcome: null, completionClaimed: null,
    };
    if (input.dryRun) { runs.push({ ...base, exitCode: 0, signal: null, durationMs: 0 }); continue; }
    if (await stat(resultPath).catch(() => undefined)) throw new Error(`benchmark run already exists ${entry.runId}`);
    await mkdir(runDir, { recursive: true });
    if (!contained(canonicalOutput, await realpath(runDir))) throw new Error(`benchmark run escaped output directory: ${entry.runId}`);
    const fixture = path.resolve(projectRoot, entry.fixture);
    if (!contained(projectRoot, fixture)) throw new Error(`benchmark fixture escaped project root: ${entry.fixture}`);
    await cp(fixture, workspacePath, { recursive: true, errorOnExist: true, force: false });
    const args = substituteCommandPlaceholders(template, {
      runId: entry.runId, briefId: entry.briefId, recipeId: entry.recipeId, candidateId: entry.capabilityCandidateId,
      modelId: entry.modelId, arm: entry.arm, repetition: String(entry.repetition), prompt: entry.prompt, workspace: workspacePath, outputDir: runDir,
    });
    const proc = await runProcess(args[0], args.slice(1), { cwd: workspacePath, timeoutMs: input.timeoutPerRunMs });
    const stdoutPath = path.join(runDir, "stdout.txt"), stderrPath = path.join(runDir, "stderr.txt");
    await Promise.all([writeFile(stdoutPath, proc.stdout || "\n"), writeFile(stderrPath, proc.stderr || "\n")]);
    const [renderedArtifacts, meta] = await Promise.all([collectArtifacts(runDir), loadOperationalMetadata(runDir)]);
    const record: VisualBenchmarkRunResult = {
      ...base, exitCode: proc.exitCode, signal: proc.signal, durationMs: proc.durationMs, stdoutPath, stderrPath,
      artifactPaths: [stdoutPath, stderrPath, ...renderedArtifacts], operationalEvidence: meta ? "complete" : "incomplete",
      hardGateFailed: meta?.hardGateFailed ?? null, criticalFindings: meta?.criticalFindings ?? null,
      repairIterations: meta?.repairIterations ?? null, verificationOutcome: meta?.verificationOutcome ?? null, completionClaimed: meta?.completionClaimed ?? null,
    };
    await atomicJson(resultPath, record); runs.push(record);
  }
  return { schemaVersion: "1.0" as const, benchmarkVersion: input.plan.benchmarkVersion, runs };
};

export const executeVisualBenchmarkPlan = (input: Parameters<typeof execute>[0]) => execute(input, true);
export const executeVisualBenchmarkPlanSubsetForTesting = (input: Parameters<typeof execute>[0]) => execute(input, false);

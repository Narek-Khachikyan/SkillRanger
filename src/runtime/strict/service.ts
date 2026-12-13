import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import "../../domains/bundled.ts";
import { getDomainPack } from "../../domains/registry.ts";
import { isCoreDomainSkill } from "../../router/metadata.ts";
import { resolveInstalledSkillRoot } from "../../installers/installed-path.ts";
import { readLockfile } from "../../lockfile/index.ts";
import { loadLocalRegistry } from "../../registry/index.ts";
import { recommendSkills } from "../../recommender/index.ts";
import { scanProject } from "../../scanner/index.ts";
import { assertValidExecutionContract, evaluateApplicability } from "./contract.ts";
import { assertSelectionsTrustedValidatorOwnership } from "../../domains/trusted-validators.ts";
import { validateJsonSchema } from "./json-schema.ts";
import { captureSourceControl } from "./git.ts";
import { createContentChunks, createStrictSkillRun } from "./reducer.ts";
import { StrictSkillRunStore } from "./store.ts";
import { StrictSkillRunError, type SkillContentChunk, type SkillRunV2, type StrictSkillSelection } from "./types.ts";
import type { PreparedSelections, PreparedSkillSelection } from "../../router/types.ts";

type RegistryEntry = Awaited<ReturnType<typeof loadLocalRegistry>>[number];
export type StartPreparedStrictSkillRunInput = {
  projectRoot: string; registryRoot: string; targetAgent: string; domain: string; intent: string;
  storeRawIntent?: boolean; skillInputs?: Record<string, Record<string, unknown>>; hostCapabilities?: string[]; now?: string;
};
export type PreparedStrictSkillInput = {
  projectRoot: string; targetAgent: string; domain: string; intent: string; rawIntent?: string;
  normalizedGoal: string; runtimeRunId: string; selections: PreparedSelections;
  metadata: Array<{ skill: RegistryEntry }>; fingerprint: Awaited<ReturnType<typeof scanProject>>;
  skillInputs: Record<string, Record<string, unknown>>; capabilities: string[]; storeRawIntent?: boolean;
};

const sha = (v: Uint8Array | string) => `sha256:${createHash("sha256").update(v).digest("hex")}`;
const locale = (intent: string): SkillRunV2["locale"] => {
  const n = intent.normalize("NFKC").toLowerCase(), cyr = /[а-яё]/u.test(n), lat = /[a-z]/u.test(n);
  return cyr && lat ? "mixed" : cyr ? "ru" : lat ? "en" : "unknown";
};
const recommendationTarget = (t: string) => ["opencode", "cursor", "gemini-cli"].includes(t) ? "generic-agent-skills" : t;
const contained = (root: string, cand: string) => cand === root || cand.startsWith(`${root}${path.sep}`);
const nested = (input: Record<string, unknown>, p: string) =>
  p.split(".").reduce<unknown>((v, k) => typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>)[k] : undefined, input);

const walkInstalled = async (root: string): Promise<string[]> => {
  const files: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, e.name), info = await lstat(full);
    if (info.isSymbolicLink()) throw new StrictSkillRunError("strict-skill-not-installed", "Installed skill packages may not contain symlinks.");
    if (info.isDirectory()) files.push(...await walkInstalled(full));
    else if (info.isFile()) files.push(full);
  }
  return files;
};

export const assertInstalledMatches = async (skill: RegistryEntry, installedRoot: string, lockChecksum: string) => {
  const expected = new Map<string, string>();
  for (const f of await walkInstalled(skill.path)) expected.set(path.relative(skill.path, f).replace(/\\/g, "/"), f);
  for (const c of skill.sharedContracts ?? []) expected.set(c.installPath.replace(/\\/g, "/"), c.path);
  const actualPaths = (await walkInstalled(installedRoot)).map((f) => path.relative(installedRoot, f).replace(/\\/g, "/")).sort();
  if (!isDeepStrictEqual(actualPaths, [...expected.keys()].sort())) throw new StrictSkillRunError("strict-skill-not-installed", `Installed skill file set mismatch: ${skill.manifest.id}.`);
  for (const [rel, src] of expected) {
    const dst = path.join(installedRoot, rel);
    if (rel === "skill.manifest.json") {
      const [srcM, dstM] = (await Promise.all([readFile(src, "utf8"), readFile(dst, "utf8")])).map((t) => JSON.parse(t) as Record<string, unknown>);
      if (dstM.checksum !== lockChecksum) throw new StrictSkillRunError("strict-skill-not-installed", `Installed manifest checksum mismatch: ${skill.manifest.id}.`);
      delete dstM.checksum;
      if (!isDeepStrictEqual(dstM, srcM)) throw new StrictSkillRunError("strict-skill-not-installed", `Installed manifest content mismatch: ${skill.manifest.id}.`);
    } else if (sha(await readFile(src)) !== sha(await readFile(dst))) {
      throw new StrictSkillRunError("strict-skill-not-installed", `Installed skill content mismatch: ${skill.manifest.id}/${rel}.`);
    }
  }
};

const installedSelection = async (input: {
  projectRoot: string; targetAgent: string; skill: RegistryEntry; role: "primary" | "companion";
  fingerprint: Awaited<ReturnType<typeof scanProject>>; skillInput: Record<string, unknown>; hostCapabilities: Set<string>;
}): Promise<StrictSkillSelection> => {
  const entry = (await readLockfile(input.projectRoot)).installed.find((c) => c.skillId === input.skill.manifest.id && c.targetAgent === input.targetAgent && c.scope === "repo");
  if (!entry || entry.checksum !== input.skill.checksum) throw new StrictSkillRunError("strict-skill-not-installed", `Strict skill is not installed from the selected checksum: ${input.skill.manifest.id}.`);
  let installedRoot: string;
  try { installedRoot = await resolveInstalledSkillRoot(path.resolve(input.projectRoot), entry.installedPath); }
  catch { throw new StrictSkillRunError("strict-skill-not-installed", `Installed skill integrity mismatch: ${input.skill.manifest.id}.`); }
  await assertInstalledMatches(input.skill, installedRoot, entry.checksum);
  const manifest = JSON.parse(await readFile(path.join(installedRoot, "skill.manifest.json"), "utf8")) as { id?: string; version?: string; execution?: { contractVersion?: string; contract?: string } };
  if (manifest.id !== input.skill.manifest.id || manifest.version !== entry.version || manifest.execution?.contractVersion !== "2.0" || !manifest.execution.contract) {
    throw new StrictSkillRunError("strict-contract-missing", `Installed skill has no strict v2 contract: ${input.skill.manifest.id}.`);
  }
  const contract = JSON.parse(await readFile(path.join(installedRoot, manifest.execution.contract), "utf8")) as unknown;
  assertValidExecutionContract(contract);
  if (contract.skillId !== manifest.id) throw new StrictSkillRunError("strict-contract-missing", "Installed execution contract skill id mismatch.");
  const readSchema = async (rel: string, label: string) => {
    const schemaPath = path.resolve(installedRoot, rel);
    if (!contained(installedRoot, schemaPath)) throw new StrictSkillRunError("strict-contract-missing", `${label} schema path escapes the skill package.`);
    const parsed = JSON.parse(await readFile(schemaPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new StrictSkillRunError("strict-contract-missing", `${label} schema is invalid.`);
    return parsed as Record<string, unknown>;
  };
  const schemaSnapshots = { input: await readSchema(contract.inputSchema, "Input"), output: await readSchema(contract.outputSchema, "Output") };
  const inputErrors = validateJsonSchema(schemaSnapshots.input, input.skillInput);
  if (inputErrors.length > 0) throw new StrictSkillRunError("run-integrity", `Strict input schema rejected ${input.skill.manifest.id}: ${inputErrors.join(" ")}`);
  const allChunks: SkillContentChunk[] = [];
  for (const mustRead of contract.mustRead) {
    const target = path.resolve(installedRoot, mustRead);
    if (!contained(installedRoot, target)) throw new StrictSkillRunError("strict-contract-missing", `mustRead path escapes the skill package: ${mustRead}.`);
    const info = await lstat(target).catch(() => undefined);
    if (!info?.isFile() || info.isSymbolicLink()) throw new StrictSkillRunError("strict-contract-missing", `mustRead file is unavailable: ${mustRead}.`);
    allChunks.push(...createContentChunks(mustRead, await readFile(target, "utf8")));
  }
  return {
    skillId: input.skill.manifest.id, role: input.role, mandatory: input.role === "primary", version: entry.version,
    packageChecksum: entry.checksum, contractChecksum: sha(JSON.stringify(contract)), contract, schemaSnapshots,
    schemaChecksums: { input: sha(JSON.stringify(schemaSnapshots.input)), output: sha(JSON.stringify(schemaSnapshots.output)) },
    input: input.skillInput, contentChunks: allChunks.map((c, ordinal) => ({ ...c, ordinal, total: allChunks.length })),
    applicable: evaluateApplicability(contract.applicability, { fingerprint: input.fingerprint, input: input.skillInput }),
    unmetPrerequisites: contract.prerequisites.filter((p) => p.kind === "capability" ? !input.hostCapabilities.has(p.capability) : nested(input.skillInput, p.path) === undefined).map(({ id }) => id),
  };
};

export const startPreparedStrictSkillRun = async (input: StartPreparedStrictSkillRunInput) => {
  if (!getDomainPack(input.domain)) throw new StrictSkillRunError("run-integrity", `Domain not found: ${input.domain}.`);
  const [fingerprint, skills] = await Promise.all([scanProject(input.projectRoot), loadLocalRegistry(input.registryRoot)]);
  const recommendations = recommendSkills(fingerprint, skills, { targetAgent: recommendationTarget(input.targetAgent), userIntent: input.intent, domainId: input.domain, hostCapabilities: input.hostCapabilities });
  if (recommendations.length === 0) throw new StrictSkillRunError("strict-contract-missing", `No strict-compatible ${input.domain} recommendation is available.`);
  const byId = new Map(skills.map((s) => [s.manifest.id, s]));
  if (!byId.get(recommendations[0].skillId)?.executionContract) throw new StrictSkillRunError("strict-contract-missing", `Primary recommendation has no strict contract: ${recommendations[0].skillId}.`);
  const hostCapabilities = new Set(input.hostCapabilities ?? []), selectedSkills: StrictSkillSelection[] = [];
  for (const [i, rec] of recommendations.filter(({ skillId }) => byId.get(skillId)?.executionContract !== undefined).entries()) {
    const skill = byId.get(rec.skillId)!;
    selectedSkills.push(await installedSelection({ projectRoot: input.projectRoot, targetAgent: input.targetAgent, skill, role: rec.role ?? (i === 0 ? "primary" : "companion"), fingerprint, skillInput: input.skillInputs?.[skill.manifest.id] ?? {}, hostCapabilities }));
  }
  assertSelectionsTrustedValidatorOwnership(selectedSkills);
  const run = createStrictSkillRun({
    runId: `run_${randomUUID()}`, domain: input.domain, targetAgent: input.targetAgent, locale: locale(input.intent),
    intent: { sha256: sha(input.intent), normalizedGoal: `${input.domain} strict lifecycle using ${selectedSkills.map(({ skillId }) => skillId).join(", ")}`, ...(input.storeRawIntent ? { raw: input.intent } : {}) },
    recommendations: recommendations.map((r, i) => ({ skillId: r.skillId, role: r.role ?? (i === 0 ? "primary" : "companion"), strictCompatible: byId.get(r.skillId)?.executionContract !== undefined })),
    excludedRecommendations: recommendations.filter(({ skillId }) => byId.get(skillId)?.executionContract === undefined).map(({ skillId }) => ({ skillId, reason: "strict-contract-missing" as const })),
    selectedSkills, sourceControl: await captureSourceControl(input.projectRoot), ...(input.now === undefined ? {} : { now: input.now }),
  });
  await new StrictSkillRunStore(input.projectRoot).create(run);
  return run;
};

export const createPreparedStrictSkillRun = async (input: PreparedStrictSkillInput): Promise<SkillRunV2> => {
  const byId = new Map(input.metadata.map(({ skill }) => [skill.manifest.id, skill]));
  const flat: PreparedSkillSelection[] = [
    input.selections.primary, ...input.selections.environment, ...input.selections.companions, ...input.selections.verification,
    ...input.selections.agentContext.filter(({ domains }) => !isCoreDomainSkill(domains)),
  ];
  const selectedSkills: StrictSkillSelection[] = [];
  for (const sel of flat) {
    const skill = byId.get(sel.skillId);
    if (!skill) throw new StrictSkillRunError("strict-contract-missing", `Selected strict skill is unavailable: ${sel.skillId}.`);
    if (!skill.executionContract) throw new StrictSkillRunError("strict-contract-missing", `Selected strict skill has no contract: ${sel.skillId}.`);
    selectedSkills.push(await installedSelection({ projectRoot: input.projectRoot, targetAgent: input.targetAgent, skill, role: sel.role === "primary" ? "primary" : "companion", fingerprint: input.fingerprint, skillInput: input.skillInputs[sel.skillId] ?? {}, hostCapabilities: new Set(input.capabilities) }));
  }
  assertSelectionsTrustedValidatorOwnership(selectedSkills);
  return createStrictSkillRun({
    runId: input.runtimeRunId, domain: input.domain, targetAgent: input.targetAgent, locale: locale(input.intent),
    intent: { sha256: sha(input.normalizedGoal), normalizedGoal: input.normalizedGoal, ...(input.storeRawIntent ? { raw: input.rawIntent ?? input.intent } : {}) },
    selectedSkills, recommendations: selectedSkills.map(({ skillId, role }) => ({ skillId, role, strictCompatible: true })),
    sourceControl: await captureSourceControl(input.projectRoot),
  });
};

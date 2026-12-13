import { createHash } from "node:crypto";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { RegistrySkill, ResolvedSharedContract } from "../types.ts";
import "../domains/bundled.ts";
import { assertValidExecutionContract } from "../runtime/strict/contract.ts";
import { assertBundledContractValidatorOwnership } from "../domains/trusted-validators.ts";
import type { ExecutionContractV2 } from "../runtime/strict/types.ts";
import { objectDepth, routerMetadataLimits } from "../router/metadata.ts";
import { assertValidSkillManifest, RegistryValidationError, validateCrossSkillReferences, validateSkillContent, type RegistryValidationIssue } from "./validation.ts";

const fileExists = (p: string) => stat(p).then(() => true, () => false);
const walkFiles = async (root: string): Promise<string[]> => {
  const files: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true })) {
    const full = path.join(root, e.name);
    if (e.isDirectory()) files.push(...(await walkFiles(full)));
    else if (e.isFile()) files.push(full);
  }
  return files;
};

const allowedRootEntries = new Set(["skills", "contracts"]);
const allowedSkillTopEntries = new Set([
  "SKILL.md", "skill.manifest.json", "references", "scripts", "assets", "agents", "tests",
  "README.md", "LICENSE", "CHANGELOG.md", "input.schema.json", "output.schema.json",
  "workflow.json", "gates.json", "evals.json", "execution.contract.json",
]);
const hasHiddenPart = (rel: string) => rel.split(path.sep).some((p) => p.startsWith(".") && p !== ".");
const pushIssue = (issues: RegistryValidationIssue[], rel: string, message: string) => issues.push({ path: rel.replace(/\\/g, "/"), message });
const isContained = (root: string, cand: string) => cand === root || cand.startsWith(`${root}${path.sep}`);

const collectRegistryLayoutIssues = async (registryRoot: string) => {
  const issues: RegistryValidationIssue[] = [];
  if (!(await fileExists(registryRoot))) return issues;
  for (const e of await readdir(registryRoot, { withFileTypes: true })) {
    if (e.name.startsWith(".")) pushIssue(issues, e.name, "Registry root must not contain hidden files or folders.");
    if (!allowedRootEntries.has(e.name)) pushIssue(issues, e.name, "Unexpected registry top-level entry.");
  }
  const skillsRoot = path.join(registryRoot, "skills");
  if (!(await fileExists(skillsRoot))) return issues;
  for (const e of await readdir(skillsRoot, { withFileTypes: true })) {
    const rel = path.join("skills", e.name);
    if (e.name.startsWith(".")) pushIssue(issues, rel, "Skills registry must not contain hidden files or folders.");
    if (!e.isDirectory()) { pushIssue(issues, rel, "Skills registry entries must be directories."); continue; }
    const top = await readdir(path.join(skillsRoot, e.name), { withFileTypes: true });
    const names = new Set(top.map((t) => t.name));
    if (!names.has("SKILL.md")) pushIssue(issues, path.join(rel, "SKILL.md"), "Skill package must contain SKILL.md.");
    if (!names.has("skill.manifest.json")) pushIssue(issues, path.join(rel, "skill.manifest.json"), "Skill package must contain skill.manifest.json.");
    for (const t of top) {
      const tRel = path.join(rel, t.name);
      if (t.name.startsWith(".") || hasHiddenPart(tRel)) pushIssue(issues, tRel, "Skill package must not contain hidden files or folders.");
      if (!allowedSkillTopEntries.has(t.name)) pushIssue(issues, tRel, "Unexpected skill package top-level entry.");
    }
  }
  return issues;
};

const collectRegistryDuplicateIssues = (skills: RegistrySkill[]) => {
  const issues: RegistryValidationIssue[] = [];
  const byId = new Map<string, RegistrySkill[]>(), byName = new Map<string, RegistrySkill[]>();
  for (const s of skills) {
    byId.set(s.manifest.id, [...(byId.get(s.manifest.id) ?? []), s]);
    byName.set(s.manifest.name, [...(byName.get(s.manifest.name) ?? []), s]);
  }
  for (const [id, dups] of byId) if (dups.length > 1) pushIssue(issues, `skills/${id}`, `Duplicate skill id used by ${dups.length} packages.`);
  for (const [name, dups] of byName) if (dups.length > 1) pushIssue(issues, `skills/${name}`, `Duplicate skill name used by ${dups.map((s) => s.manifest.id).join(", ")}.`);
  return issues;
};

const assertNoIssues = (label: string, issues: RegistryValidationIssue[]) => {
  if (issues.length > 0) throw new RegistryValidationError(`${label}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`, issues);
};

export const computeSkillChecksum = async (skillRoot: string, sharedContracts: ResolvedSharedContract[] = []) => {
  const hash = createHash("sha256");
  for (const file of (await walkFiles(skillRoot)).sort()) {
    hash.update(path.relative(skillRoot, file)).update("\0").update(Uint8Array.from(await readFile(file))).update("\0");
  }
  for (const c of [...sharedContracts].sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(c.installPath.replace(/\\/g, "/")).update("\0").update(Uint8Array.from(await readFile(c.path))).update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
};

const resolveSharedContracts = async (registryRoot: string, ids: string[] = []): Promise<ResolvedSharedContract[]> => {
  if (ids.length === 0) return [];
  const contractsRoot = path.resolve(registryRoot, "contracts");
  const rootInfo = await lstat(contractsRoot).catch(() => undefined);
  if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw new Error("Shared contracts root must be a real directory");
  const canonicalRoot = await realpath(contractsRoot);
  const resolved: ResolvedSharedContract[] = [];
  for (const id of [...ids].sort()) {
    if (!/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(id)) throw new Error(`Invalid shared contract id: ${id}`);
    const contractPath = path.resolve(contractsRoot, `${id}.md`);
    if (!isContained(contractsRoot, contractPath)) throw new Error(`Shared contract escaped contracts root: ${id}`);
    let cur = contractsRoot;
    for (const comp of ["", ...path.relative(contractsRoot, contractPath).split(path.sep)]) {
      if (comp) cur = path.join(cur, comp);
      const info = await lstat(cur).catch(() => undefined);
      if (!info) throw new Error(`Shared contract not found: ${id}`);
      if (info.isSymbolicLink()) throw new Error(`Shared contract path contains a symlink: ${id}`);
    }
    if (!isContained(canonicalRoot, await realpath(contractPath))) throw new Error(`Shared contract escaped contracts root: ${id}`);
    if (!(await lstat(contractPath)).isFile()) throw new Error(`Shared contract not found: ${id}`);
    const bytes = await readFile(contractPath);
    resolved.push({
      id, path: contractPath, checksum: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
      installPath: `references/shared/${id.replaceAll("/", "--")}.md`,
    });
  }
  return resolved;
};

export const assertSkillIntegrity = async (skill: RegistrySkill) => {
  if (!/^sha256:[a-f0-9]{64}$/.test(skill.checksum)) return;
  const actual = await computeSkillChecksum(skill.path, skill.sharedContracts ?? []);
  if (actual !== skill.checksum || (skill.manifest.checksum !== undefined && actual !== skill.manifest.checksum)) {
    throw new Error(`stale skill integrity for ${skill.manifest.id}`);
  }
};

export const loadLocalRegistry = async (registryRoot = path.resolve("registry")): Promise<RegistrySkill[]> => {
  const root = path.resolve(registryRoot), skillsRoot = path.join(root, "skills");
  assertNoIssues(`Invalid local registry at ${root}`, await collectRegistryLayoutIssues(root));
  if (!(await fileExists(skillsRoot))) return [];

  const skills: RegistrySkill[] = [];
  for (const entry of await readdir(skillsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillRoot = path.join(skillsRoot, entry.name);
    const manifestPath = path.join(skillRoot, "skill.manifest.json"), skillPath = path.join(skillRoot, "SKILL.md");
    if (!(await fileExists(manifestPath)) || !(await fileExists(skillPath))) continue;

    const manifestText = await readFile(manifestPath, "utf8");
    if (Buffer.byteLength(manifestText, "utf8") > routerMetadataLimits.maxManifestBytes) throw new Error(`Skill manifest exceeds ${routerMetadataLimits.maxManifestBytes} bytes: ${manifestPath}`);
    const manifestJson = JSON.parse(manifestText) as unknown;
    if (objectDepth(manifestJson) > routerMetadataLimits.maxObjectDepth) throw new Error(`Skill manifest exceeds object depth ${routerMetadataLimits.maxObjectDepth}: ${manifestPath}`);
    const skillText = await readFile(skillPath, "utf8");
    const manifest = assertValidSkillManifest(manifestJson, manifestPath, { folderName: entry.name, registryRoot: root, skillRoot, skillText });
    const sharedContracts = await resolveSharedContracts(root, manifest.execution?.sharedContracts);
    let executionContract: ExecutionContractV2 | undefined;
    if (manifest.execution?.contractVersion === "2.0") {
      const parsed = JSON.parse(await readFile(path.join(skillRoot, manifest.execution.contract!), "utf8")) as unknown;
      assertValidExecutionContract(parsed);
      assertBundledContractValidatorOwnership(parsed);
      if (parsed.skillId !== manifest.id) throw new Error(`Execution contract skillId must match ${manifest.id}.`);
      if (parsed.inputSchema !== manifest.execution.inputSchema || parsed.outputSchema !== manifest.execution.outputSchema) throw new Error(`Execution contract schema paths must match the manifest for ${manifest.id}.`);
      for (const req of parsed.mustRead) {
        if (!sharedContracts.some(({ installPath }) => installPath === req) && !(await fileExists(path.join(skillRoot, req)))) throw new Error(`Execution contract mustRead file does not exist: ${req}.`);
      }
      executionContract = parsed;
    }
    const contentIssues = validateSkillContent(skillText, skillRoot, {
      lane: manifest.routing?.lane, skillId: manifest.id, requiredCapabilities: manifest.verification?.requiredCapabilities,
      enforceContracts: manifest.source.type === "curated",
      materializedSharedContractPaths: new Set(sharedContracts.map(({ installPath }) => installPath)),
    });
    const warnings = contentIssues.filter((i) => i.path === "SKILL.md" && i.message.includes("threshold"));
    for (const issue of warnings) console.warn(`${manifest.id}/${issue.path}: ${issue.message}`);
    assertNoIssues(`Invalid skill content at ${skillPath}`, contentIssues.filter((i) => !warnings.includes(i)));
    const checksum = await computeSkillChecksum(skillRoot, sharedContracts);
    skills.push({ manifest: { ...manifest, checksum }, path: skillRoot, skillPath, checksum, sharedContracts, ...(executionContract ? { executionContract } : {}) });
  }
  assertNoIssues(`Invalid local registry at ${root}`, collectRegistryDuplicateIssues(skills));
  assertNoIssues(`Invalid local registry at ${root}`, validateCrossSkillReferences(skills));
  return skills.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
};

export const findSkill = async (skillId: string, registryRoot?: string) => (await loadLocalRegistry(registryRoot)).find((s) => s.manifest.id === skillId);
export const validateLocalRegistry = async (registryRoot?: string) => ({
  ok: true,
  skills: (await loadLocalRegistry(registryRoot)).map((s) => ({ id: s.manifest.id, checksum: s.checksum })),
});

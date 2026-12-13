import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import "../domains/bundled.ts";
import { listProjectSignalProviders } from "./providers.ts";
import type { PackageJson, ProjectSignalContext } from "./types.ts";
import type { ProjectFingerprint, Signal } from "../types.ts";

const fileExists = (fp: string) => stat(fp).then(() => true, () => false);
const readJson = async <T>(fp: string): Promise<T | undefined> => {
  try { return JSON.parse(await readFile(fp, "utf8")) as T; } catch { return undefined; }
};
const hasAnyFile = async (root: string, names: string[]) => {
  const hits: string[] = [];
  for (const name of names) if (await fileExists(path.join(root, name))) hits.push(name);
  return hits;
};
const signal = (name: string, confidence: number, evidence: string[]): Signal => ({ name, confidence, evidence });

const detectPackageManager = async (root: string): Promise<ProjectFingerprint["packageManager"] | undefined> => {
  for (const [name, lockfile] of [["pnpm", "pnpm-lock.yaml"], ["npm", "package-lock.json"], ["yarn", "yarn.lock"], ["bun", "bun.lockb"]] as const) {
    if (await fileExists(path.join(root, lockfile))) return { name, confidence: 0.95, evidence: [lockfile] };
  }
  return (await fileExists(path.join(root, "package.json"))) ? { name: "npm", confidence: 0.45, evidence: ["package.json"] } : undefined;
};

const depVersion = (pkg: PackageJson | undefined, name: string) => pkg?.dependencies?.[name] ?? pkg?.devDependencies?.[name];
const depEvidence = (pkg: PackageJson | undefined, name: string) => [
  ...(pkg?.dependencies?.[name] ? [`dependencies.${name}`] : []),
  ...(pkg?.devDependencies?.[name] ? [`devDependencies.${name}`] : []),
];
const depMajor = (pkg: PackageJson | undefined, name: string) => {
  const m = depVersion(pkg, name)?.match(/\d+/);
  return m ? Number(m[0]) : undefined;
};

const ignoredDirs = new Set(["node_modules", ".git", ".skillranger", ".next", "dist", "coverage"]);
const scanFiles = async (root: string, maxFiles = 500): Promise<{ files: string[]; truncated: boolean; limit: number }> => {
  const found: string[] = [];
  let truncated = false;
  const walk = async (dir: string) => {
    if (found.length >= maxFiles) { truncated = true; return; }
    let entries;
    try { entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name)); } catch { return; }
    for (const entry of entries) {
      if (found.length >= maxFiles) { truncated = true; break; }
      if (ignoredDirs.has(entry.name) || entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(fullPath);
      else found.push(path.relative(root, fullPath).split(path.sep).join("/"));
    }
  };
  await walk(root);
  if (found.length >= maxFiles) truncated = true;
  return { files: found, truncated, limit: maxFiles };
};

export const scanProject = async (projectRoot: string): Promise<ProjectFingerprint> => {
  const root = path.resolve(projectRoot);
  const pkg = await readJson<PackageJson>(path.join(root, "package.json"));
  const { files, truncated, limit } = await scanFiles(root);
  const signals = new Set<string>(files);
  const tags = new Set<string>();
  const warnings: string[] = truncated ? [`File scan stopped after ${limit} entries; project fingerprint may be incomplete.`] : [];
  const frameworks: Signal[] = [];
  const styling: Signal[] = [];
  const testing: ProjectFingerprint["testing"] = [];
  const languages: Signal[] = [];
  const infrastructure: Signal[] = [];
  const projectTypes: ProjectFingerprint["projectTypes"] = [];

  if (pkg) { signals.add("package.json"); tags.add("javascript"); }

  const tsEvidence = [...(await hasAnyFile(root, ["tsconfig.json"])), ...files.filter((f) => /\.tsx?$/.test(f)).slice(0, 3), ...depEvidence(pkg, "typescript")];
  if (tsEvidence.length > 0) { languages.push(signal("typescript", 0.96, tsEvidence)); tags.add("typescript"); }
  else if (pkg) languages.push(signal("javascript", 0.8, ["package.json"]));

  const pyEvidence = [...(await hasAnyFile(root, ["pyproject.toml", "requirements.txt", "Pipfile", "setup.py"])), ...files.filter((f) => f.endsWith(".py")).slice(0, 3)];
  if (pyEvidence.length > 0) { languages.push(signal("python", 0.9, pyEvidence)); tags.add("python"); }

  for (const [name, type, conf] of [["vitest", "unit", 0.78], ["jest", "unit", 0.76]] as const) {
    const ev = depEvidence(pkg, name);
    if (ev.length > 0) { testing.push({ ...signal(name, conf, ev), type }); tags.add("testing"); }
  }

  const ctx: ProjectSignalContext = {
    root, packageJson: pkg, files, signal,
    hasAnyFile: (names) => hasAnyFile(root, names),
    dependencyVersion: (name) => depVersion(pkg, name),
    dependencyEvidence: (name) => depEvidence(pkg, name),
    dependencyMajorVersion: (name) => depMajor(pkg, name),
  };
  for (const provider of listProjectSignalProviders()) {
    const c = await provider.detect(ctx);
    projectTypes.push(...(c.projectTypes ?? []));
    frameworks.push(...(c.frameworks ?? []));
    styling.push(...(c.styling ?? []));
    testing.push(...(c.testing ?? []));
    infrastructure.push(...(c.infrastructure ?? []));
    for (const tag of c.tags ?? []) tags.add(tag);
    warnings.push(...(c.warnings ?? []));
  }

  const dockerFiles = await hasAnyFile(root, ["Dockerfile", "docker-compose.yml", "docker-compose.yaml"]);
  if (dockerFiles.length) { infrastructure.push(signal("docker", 0.8, dockerFiles)); tags.add("devops-platform"); }
  for (const folder of await hasAnyFile(root, ["app", "pages", "src", "components", "server", "api", "packages"])) signals.add(`${folder}/`);

  const [agentsMd, codexSkills, claudeSkills] = await Promise.all([
    hasAnyFile(root, ["AGENTS.md"]), hasAnyFile(root, [".agents/skills"]), hasAnyFile(root, [".claude/skills"]),
  ]);
  if (!agentsMd.length) warnings.push("No AGENTS.md found for repo-local agent guidance.");
  if (!codexSkills.length) warnings.push("No repo-local Codex/generic skills found.");
  if (tags.has("devops-platform")) projectTypes.push({ type: "devops-platform", confidence: 0.72, evidence: ["Docker config"] });

  return {
    schemaVersion: "1.0",
    root,
    packageManager: await detectPackageManager(root),
    projectTypes, languages, frameworks, styling, testing, infrastructure,
    dependencies: [...new Set([...Object.keys(pkg?.dependencies ?? {}), ...Object.keys(pkg?.devDependencies ?? {})])].sort(),
    agentContext: {
      agentsMd: { present: agentsMd.length > 0, paths: agentsMd },
      codexSkills: { present: codexSkills.length > 0, paths: codexSkills },
      claudeSkills: { present: claudeSkills.length > 0, paths: claudeSkills },
    },
    signals: [...signals].sort(),
    tags: [...tags].sort(),
    warnings,
  };
};

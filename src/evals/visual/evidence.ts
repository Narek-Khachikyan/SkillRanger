import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import path from "node:path";
import { contained, exactKeys, isRecord, renderedExtension, safeRelativePath } from "./operational.ts";
import type { VisualBenchmarkRunResult } from "./types.ts";

const rootExclusions = new Set(["workspace", "run-result.json", "run-metadata.json", "stdout.txt", "stderr.txt", "artifact-manifest.json"]);

const assertRealDir = (dirPath: string, message: string) => {
  const info = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error(message);
};

const assertContainedFile = (canonicalRoot: string, filePath: string, label: string) => {
  const info = lstatSync(filePath, { throwIfNoEntry: false });
  if (!info?.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`${label} must be a non-empty regular file: ${filePath}`);
  if (!contained(canonicalRoot, realpathSync(filePath))) throw new Error(`${label} escaped isolated run directory: ${filePath}`);
};

const manifestArtifacts = (runRoot: string): string[] | undefined => {
  const manifestPath = path.join(runRoot, "artifact-manifest.json");
  const info = lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!info) return undefined;
  if (!info.isFile() || info.isSymbolicLink() || info.size === 0) throw new Error(`invalid benchmark artifact manifest: ${manifestPath}`);
  let v: unknown;
  try { v = JSON.parse(readFileSync(manifestPath, "utf8")); }
  catch { throw new Error(`invalid benchmark artifact manifest: ${manifestPath}`); }
  if (!isRecord(v) || !exactKeys(v, ["schemaVersion", "artifacts"]) || v.schemaVersion !== "1.0" || !Array.isArray(v.artifacts) || !v.artifacts.every(safeRelativePath) || new Set(v.artifacts).size !== v.artifacts.length) {
    throw new Error(`invalid benchmark artifact manifest: ${manifestPath}`);
  }
  return v.artifacts.map((a) => path.resolve(runRoot, a)).sort();
};

const discoveredRenderedArtifacts = (runRoot: string): string[] => {
  const out: string[] = [];
  const visit = (dir: string, isRoot: boolean) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (isRoot && rootExclusions.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) throw new Error(`benchmark artifact must not be a symlink: ${full}`);
      if (e.isDirectory()) visit(full, false);
      else if (e.isFile() && renderedExtension.test(e.name)) out.push(path.resolve(full));
    }
  };
  visit(runRoot, true);
  return out.sort();
};

export const assertVisualBenchmarkEvidence = (result: VisualBenchmarkRunResult): void => {
  if (typeof result.resultPath !== "string" || !result.resultPath || typeof result.workspacePath !== "string" || !result.workspacePath || !Array.isArray(result.artifactPaths)) {
    throw new Error(`invalid benchmark evidence contract for ${result.runId}`);
  }
  const resultPath = path.resolve(result.resultPath), runRoot = path.dirname(resultPath);
  if (path.basename(resultPath) !== "run-result.json" || path.basename(runRoot) !== result.runId) throw new Error(`benchmark result must use its isolated run directory: ${result.resultPath}`);
  assertRealDir(runRoot, `benchmark run directory must be a real directory: ${runRoot}`);
  const canonicalRoot = realpathSync(runRoot), manifest = manifestArtifacts(runRoot);
  assertContainedFile(canonicalRoot, resultPath, "benchmark result");

  const workspacePath = path.resolve(result.workspacePath);
  if (workspacePath !== path.join(runRoot, "workspace") || !contained(runRoot, workspacePath)) throw new Error(`benchmark workspace escaped isolated run directory: ${workspacePath}`);
  assertRealDir(workspacePath, `benchmark workspace must be an isolated real directory: ${workspacePath}`);
  if (!contained(canonicalRoot, realpathSync(workspacePath))) throw new Error(`benchmark workspace escaped isolated run directory: ${workspacePath}`);

  const stdoutPath = typeof result.stdoutPath === "string" ? path.resolve(result.stdoutPath) : undefined;
  const stderrPath = typeof result.stderrPath === "string" ? path.resolve(result.stderrPath) : undefined;
  if (stdoutPath !== path.join(runRoot, "stdout.txt") || stderrPath !== path.join(runRoot, "stderr.txt") ||
    !result.artifactPaths.some((a) => typeof a === "string" && path.resolve(a) === stdoutPath) ||
    !result.artifactPaths.some((a) => typeof a === "string" && path.resolve(a) === stderrPath)) {
    throw new Error(`benchmark run logs must be retained inside its isolated run directory: ${result.runId}`);
  }
  assertContainedFile(canonicalRoot, stdoutPath, "benchmark stdout");
  assertContainedFile(canonicalRoot, stderrPath, "benchmark stderr");

  if (new Set(result.artifactPaths).size !== result.artifactPaths.length) throw new Error(`benchmark artifact manifest contains duplicate paths for ${result.runId}`);
  for (const a of result.artifactPaths) {
    if (typeof a !== "string" || !a) throw new Error(`invalid benchmark artifact path for ${result.runId}`);
    const resolved = path.resolve(a);
    if (!contained(runRoot, resolved)) throw new Error(`benchmark artifact escaped isolated run directory: ${a}`);
    assertContainedFile(canonicalRoot, resolved, "benchmark artifact");
    if (resolved !== stdoutPath && resolved !== stderrPath && !renderedExtension.test(resolved) && (!manifest || !/\.json$/i.test(resolved))) {
      throw new Error(`unsupported benchmark artifact type: ${a}`);
    }
  }
  const recorded = result.artifactPaths.map((a) => path.resolve(a)).filter((a) => a !== stdoutPath && a !== stderrPath).sort();
  const discovered = discoveredRenderedArtifacts(runRoot);
  if (manifest) {
    const manifestRendered = manifest.filter((a) => renderedExtension.test(a));
    if (manifestRendered.length !== discovered.length || manifestRendered.some((a, i) => a !== discovered[i])) throw new Error(`benchmark artifact manifest mismatch for ${result.runId}`);
  }
  const expected = manifest ?? discovered;
  if (recorded.length !== expected.length || recorded.some((a, i) => a !== expected[i])) throw new Error(`benchmark artifact manifest mismatch for ${result.runId}`);
  for (const a of expected) if (!renderedExtension.test(a) && !/\.json$/i.test(a)) throw new Error(`unsupported benchmark artifact type: ${a}`);
};

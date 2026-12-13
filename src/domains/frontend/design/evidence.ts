import { lstat, mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { executeAdapterJson } from "./adapter.ts";
import { isUiCapturePathWithin, type BrowserObservationCapturePlan, type UiCaptureMatrixEntry, type UiEvidenceCapturePlan } from "./evidence-plan.ts";
import type { UiEvidenceBundle } from "./evidence-types.ts";
import type { BrowserObservation } from "./types.ts";
import { createUiEvidenceCapture, isRecord, parseLegacyBrowserObservation, parseUiEvidencePayload } from "./ui-evidence.ts";

type CaptureOutput = { path: string; kind: "screenshot" | "output" };

const realpathFromExistingAncestor = async (value: string) => {
  let ancestor = value;
  const missingTail: string[] = [];
  while (true) {
    try { await lstat(ancestor); } catch (error) {
      if ((error as { code?: unknown })?.code !== "ENOENT") throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      missingTail.unshift(path.basename(ancestor));
      ancestor = parent;
      continue;
    }
    if (missingTail.length > 0 && !(await stat(ancestor)).isDirectory()) throw new Error("an existing output-path ancestor is not a directory");
    return path.resolve(await realpath(ancestor), ...missingTail);
  }
};

const assertCanonicalPath = async (outputRoot: string, canonicalRoot: string, target: CaptureOutput, label: string) => {
  const resolved = path.resolve(target.path);
  const canonical = await realpathFromExistingAncestor(resolved).catch(() => undefined);
  if (!isUiCapturePathWithin(outputRoot, resolved) || !canonical || !isUiCapturePathWithin(canonicalRoot, canonical)) {
    throw new Error(`${label} ${target.kind} escapes output directory: ${resolved}`);
  }
};

const executeCaptureMatrix = async <T>(input: {
  plan: { baseUrl: string; route: string; outputDir: string; entries: UiCaptureMatrixEntry[] };
  commandTemplate: string; projectRoot?: string; timeoutPerCaptureMs?: number;
  assertArtifactPath?: (artifactPath: string) => Promise<void>; outputTargets?: CaptureOutput[];
  captureLabel: string; screenshotError: (p: string) => string; parseCapture: (value: unknown, entry: UiCaptureMatrixEntry) => T;
}): Promise<T[]> => {
  const outputRoot = path.resolve(input.plan.outputDir);
  if ((await stat(outputRoot).catch(() => undefined))?.isDirectory() === false) throw new Error(`${input.captureLabel} output directory is not a directory: ${outputRoot}`);
  const canonicalRoot = await realpathFromExistingAncestor(outputRoot).catch(() => undefined);
  if (!canonicalRoot) throw new Error(`${input.captureLabel} output directory cannot be resolved safely: ${outputRoot}`);

  const checkTarget = async (target: CaptureOutput, mustNotExist: boolean) => {
    const resolved = path.resolve(target.path);
    await input.assertArtifactPath?.(resolved);
    await assertCanonicalPath(outputRoot, canonicalRoot, target, input.captureLabel);
    if (mustNotExist && await stat(resolved).catch(() => undefined)) throw new Error(`${input.captureLabel} ${target.kind} already exists: ${resolved}`);
  };

  const targets: CaptureOutput[] = [...input.plan.entries.map(({ screenshotPath }) => ({ path: screenshotPath, kind: "screenshot" as const })), ...(input.outputTargets ?? [])];
  const seen = new Set<string>();
  for (const target of targets) {
    const resolved = path.resolve(target.path);
    if (!isUiCapturePathWithin(outputRoot, resolved)) throw new Error(`${input.captureLabel} ${target.kind} escapes output directory: ${resolved}`);
    if (seen.has(resolved)) throw new Error(`${input.captureLabel} duplicate capture output path: ${resolved}`);
    seen.add(resolved);
  }
  for (const target of targets) await checkTarget(target, true);

  const captures: T[] = [];
  try {
    for (const entry of input.plan.entries) {
      const target: CaptureOutput = { path: entry.screenshotPath, kind: "screenshot" };
      await checkTarget(target, false);
      await mkdir(path.dirname(entry.screenshotPath), { recursive: true });
      await input.assertArtifactPath?.(entry.screenshotPath);
      let raw: unknown;
      try {
        raw = await executeAdapterJson({
          commandTemplate: input.commandTemplate, cwd: input.projectRoot, timeoutMs: input.timeoutPerCaptureMs,
          replacements: { "{{url}}": `${input.plan.baseUrl}${input.plan.route}`, "{{route}}": input.plan.route, "{{width}}": String(entry.viewport.width), "{{height}}": String(entry.viewport.height), "{{state}}": entry.state, "{{screenshotPath}}": entry.screenshotPath },
        });
      } catch (error) {
        if (error instanceof Error && error.message === "Browser adapter returned invalid JSON.") throw new Error(`Browser adapter returned invalid JSON for ${entry.viewport.width}px ${entry.state}.`);
        throw error;
      }
      await checkTarget(target, false);
      const parsed = input.parseCapture(raw, entry);
      const shot = await stat(entry.screenshotPath).catch(() => undefined);
      if (!shot?.isFile() || shot.size === 0) throw new Error(input.screenshotError(entry.screenshotPath));
      captures.push(parsed);
    }
    for (const target of input.outputTargets ?? []) await checkTarget(target, true);
  } catch (error) {
    const existing = await Promise.all(input.plan.entries.map(async ({ screenshotPath }) => (await stat(screenshotPath).catch(() => undefined))?.isFile() ? screenshotPath : undefined));
    const paths = [...new Set(existing.filter((p): p is string => Boolean(p)))];
    throw new Error(`${error instanceof Error ? error.message : String(error)} Captured screenshots retained: ${paths.join(", ") || "none"}`);
  }
  return captures;
};

export const executeBrowserObservationCapture = async (input: {
  plan: BrowserObservationCapturePlan; commandTemplate: string; outputPath?: string; projectRoot?: string; timeoutPerObservationMs?: number;
}) => {
  const observations = await executeCaptureMatrix<BrowserObservation>({
    plan: input.plan, commandTemplate: input.commandTemplate, projectRoot: input.projectRoot, timeoutPerCaptureMs: input.timeoutPerObservationMs,
    outputTargets: input.outputPath ? [{ path: input.outputPath, kind: "output" }] : [], captureLabel: "Browser observation",
    screenshotError: (p) => `Browser adapter did not create screenshot: ${p} (non-empty screenshot required)`,
    parseCapture: (value, entry) => {
      if (!isRecord(value)) throw new Error("Browser adapter must return one JSON object per invocation.");
      return { schemaVersion: "1.0", viewport: entry.viewport, route: input.plan.route, state: entry.state, ...parseLegacyBrowserObservation(value), screenshotPath: entry.screenshotPath };
    },
  });
  if (input.outputPath) { await mkdir(path.dirname(input.outputPath), { recursive: true }); await writeFile(input.outputPath, `${JSON.stringify(observations, null, 2)}\n`, "utf8"); }
  return observations;
};

export const executeUiEvidenceCapture = async (input: {
  plan: UiEvidenceCapturePlan; commandTemplate: string; projectRoot?: string; timeoutPerCaptureMs?: number; assertArtifactPath?: (artifactPath: string) => Promise<void>;
}): Promise<UiEvidenceBundle> => {
  const bundlePath = path.join(input.plan.outputDir, "bundle.json");
  const captures = await executeCaptureMatrix({
    plan: input.plan, commandTemplate: input.commandTemplate, projectRoot: input.projectRoot, timeoutPerCaptureMs: input.timeoutPerCaptureMs,
    assertArtifactPath: input.assertArtifactPath, outputTargets: [{ path: bundlePath, kind: "output" }], captureLabel: "UI evidence",
    screenshotError: (p) => `Browser adapter did not create a non-empty screenshot: ${p}`,
    parseCapture: (raw, entry) => { const p = parseUiEvidencePayload(raw, { requireMechanical: true }); return createUiEvidenceCapture({ entry, route: input.plan.route, browser: p.browser, mechanicalSnapshot: p.mechanical! }); },
  });
  const bundle: UiEvidenceBundle = {
    schemaVersion: "1.0", evidenceLevel: "verifiable", id: input.plan.id, variantId: input.plan.variantId, iteration: input.plan.iteration,
    sourceIdentity: input.plan.sourceIdentity, route: input.plan.route, capturedAt: new Date().toISOString(),
    requiredViewports: input.plan.requiredViewports, requiredStates: input.plan.requiredStates, captures, adapterCapabilities: ["browser", "screenshots"],
  };
  await input.assertArtifactPath?.(bundlePath);
  await mkdir(input.plan.outputDir, { recursive: true });
  const tempPath = `${bundlePath}.${process.pid}.${Date.now()}.tmp`;
  await input.assertArtifactPath?.(bundlePath);
  await input.assertArtifactPath?.(tempPath);
  await writeFile(tempPath, `${JSON.stringify(bundle, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  await input.assertArtifactPath?.(tempPath);
  await input.assertArtifactPath?.(bundlePath);
  await rename(tempPath, bundlePath);
  await input.assertArtifactPath?.(bundlePath);
  return bundle;
};

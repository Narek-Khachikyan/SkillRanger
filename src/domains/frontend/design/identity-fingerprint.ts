import { canonicalizeJson } from "../../../runtime/skill-run/validation.ts";
import type { VerifiedRunDirection } from "../../../runtime/strict/types.ts";
import { isRecord, isStringArray } from "./validate-utils.ts";

export const defaultDiversificationCount = 3;
export const themeAxisKeys = ["paperBand", "displayStyle", "accentHue"] as const;

export type DiversificationSnapshot = { runIds: string[]; directionDigests: string[] };
export type DesignIdentityFingerprintParts = {
  macrostructure?: string;
  themeAxes?: { paperBand?: string; displayStyle?: string; accentHue?: string };
  composition?: string;
  material?: string;
};
export type DiversificationComparison = { runId: string; directionDigest: string; sameFingerprint: boolean };
export type DiversificationGateResult = {
  passed: boolean;
  snapshot: DiversificationSnapshot;
  comparisons: DiversificationComparison[];
  sameFingerprintRunIds: string[];
  message: string;
};

const normalized = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;

export const designIdentityFingerprintParts = (direction: unknown): DesignIdentityFingerprintParts | undefined => {
  if (!isRecord(direction)) return undefined;
  const axes = isRecord(direction.axes) ? direction.axes : undefined;
  const theme = isRecord(direction.themeAxes) ? direction.themeAxes : undefined;
  const macro = normalized(direction.macrostructure);
  const comp = normalized(axes?.composition);
  const mat = normalized(axes?.material);
  return {
    ...(macro === undefined ? {} : { macrostructure: macro }),
    ...(theme === undefined ? {} : {
      themeAxes: {
        ...(normalized(theme.paperBand) === undefined ? {} : { paperBand: normalized(theme.paperBand) }),
        ...(normalized(theme.displayStyle) === undefined ? {} : { displayStyle: normalized(theme.displayStyle) }),
        ...(normalized(theme.accentHue) === undefined ? {} : { accentHue: normalized(theme.accentHue) }),
      },
    }),
    ...(comp === undefined ? {} : { composition: comp }),
    ...(mat === undefined ? {} : { material: mat }),
  };
};

export const designIdentityFingerprint = (direction: unknown): string | undefined => {
  const parts = designIdentityFingerprintParts(direction);
  if (!parts) return undefined;
  return JSON.stringify([
    "identity-fingerprint",
    parts.macrostructure ?? "",
    parts.themeAxes?.paperBand ?? "",
    parts.themeAxes?.displayStyle ?? "",
    parts.themeAxes?.accentHue ?? "",
    parts.composition ?? "",
    parts.material ?? "",
  ]);
};

export const serializeDiversificationMessage = (input: {
  passed: boolean;
  snapshot: DiversificationSnapshot;
  sameFingerprintRunIds: string[];
}): string => canonicalizeJson({ gate: "identity-diversification", ...input });

export const parseDiversificationMessage = (message: string): {
  passed: boolean;
  snapshot: DiversificationSnapshot;
  sameFingerprintRunIds: string[];
} | undefined => {
  let parsed: unknown;
  try { parsed = JSON.parse(message); } catch { return undefined; }
  if (!isRecord(parsed) || parsed.gate !== "identity-diversification"
    || typeof parsed.passed !== "boolean" || !Array.isArray(parsed.sameFingerprintRunIds)) return undefined;
  const snap = isRecord(parsed.snapshot) ? parsed.snapshot : undefined;
  if (!snap || !isStringArray(snap.runIds) || !isStringArray(snap.directionDigests)
    || snap.runIds.length !== snap.directionDigests.length) return undefined;
  return {
    passed: parsed.passed,
    snapshot: { runIds: snap.runIds, directionDigests: snap.directionDigests },
    sameFingerprintRunIds: parsed.sameFingerprintRunIds.filter((id): id is string => typeof id === "string"),
  };
};

const failResult = (extra: Record<string, unknown>): DiversificationGateResult => ({
  passed: false,
  snapshot: { runIds: [], directionDigests: [] },
  comparisons: [],
  sameFingerprintRunIds: [],
  message: canonicalizeJson({ gate: "identity-diversification", passed: false, ...extra }),
});

export const evaluateDiversificationGate = (input: {
  direction: unknown;
  verifiedRuns: readonly VerifiedRunDirection[];
  count: number;
  recordedSnapshot?: DiversificationSnapshot;
}): DiversificationGateResult => {
  const fingerprint = designIdentityFingerprint(input.direction);
  if (fingerprint === undefined) return failResult({ reason: "no-direction-fingerprint" });

  let compared: VerifiedRunDirection[];
  if (input.recordedSnapshot !== undefined) {
    const byRunId = new Map(input.verifiedRuns.map((run) => [run.runId, run]));
    const recorded = input.recordedSnapshot;
    for (const [i, runId] of recorded.runIds.entries()) {
      const run = byRunId.get(runId);
      if (!run) return failResult({ drift: `recorded verified run ${runId} is no longer present.` });
      if (run.directionDigest !== recorded.directionDigests[i]) return failResult({ drift: `recorded direction digest for ${runId} changed.` });
    }
    compared = recorded.runIds.map((id) => byRunId.get(id)!);
  } else {
    const count = Number.isInteger(input.count) && input.count >= 1 ? input.count : defaultDiversificationCount;
    compared = input.verifiedRuns.slice(0, count);
  }

  const comparisons: DiversificationComparison[] = compared.map((run) => ({
    runId: run.runId,
    directionDigest: run.directionDigest,
    sameFingerprint: designIdentityFingerprint(run.direction) === fingerprint,
  }));
  const sameFingerprintRunIds = comparisons.filter((c) => c.sameFingerprint).map((c) => c.runId);
  const snapshot: DiversificationSnapshot = {
    runIds: compared.map((r) => r.runId),
    directionDigests: compared.map((r) => r.directionDigest),
  };
  const passed = sameFingerprintRunIds.length === 0;
  return { passed, snapshot, comparisons, sameFingerprintRunIds, message: serializeDiversificationMessage({ passed, snapshot, sameFingerprintRunIds }) };
};

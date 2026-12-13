import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { assertFinalizedVerified } from "../../../runtime/strict/finalization.ts";
import type { SkillRunV2, VerifiedRunDirection } from "../../../runtime/strict/types.ts";
import { defaultDiversificationCount, designIdentityFingerprintParts, themeAxisKeys, type DesignIdentityFingerprintParts } from "./identity-fingerprint.ts";
import { hasOnlyKeys, isRecord, nonEmpty } from "./validate-utils.ts";

export const diversificationLogFileName = "diversification-log.json";
export const diversificationLogDirectory = ".design";
export const diversificationLogPath = (projectRoot: string) =>
  path.join(projectRoot, diversificationLogDirectory, diversificationLogFileName);

export type DiversificationLogEntry = {
  runId: string;
  updatedAt: string;
  directionDigest: string;
  identity?: DesignIdentityFingerprintParts;
};

export type DiversificationLog = {
  schemaVersion: "1.0";
  kind: "frontend-diversification-log";
  derivedAt: string;
  source: "verified-run-facts";
  entries: DiversificationLogEntry[];
};

export const deriveDiversificationLog = (
  verifiedRuns: readonly VerifiedRunDirection[],
  derivedAt: string,
  count = defaultDiversificationCount,
): DiversificationLog => ({
  schemaVersion: "1.0",
  kind: "frontend-diversification-log",
  derivedAt,
  source: "verified-run-facts",
  entries: [...verifiedRuns]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, Number.isInteger(count) && count >= 1 ? count : defaultDiversificationCount)
    .map((run) => {
      const identity = designIdentityFingerprintParts(run.direction);
      return { runId: run.runId, updatedAt: run.updatedAt, directionDigest: run.directionDigest, ...(identity === undefined ? {} : { identity }) };
    }),
});

const entryKeys = ["runId", "updatedAt", "directionDigest", "identity"] as const;
const identityKeys = ["macrostructure", "themeAxes", "composition", "material"] as const;

const canonicalIdentity = (value: unknown): DesignIdentityFingerprintParts | undefined => {
  if (!isRecord(value) || !hasOnlyKeys(value, identityKeys)) return undefined;
  if (value.themeAxes !== undefined) {
    if (!isRecord(value.themeAxes) || !hasOnlyKeys(value.themeAxes, themeAxisKeys) || Object.values(value.themeAxes).every((e) => !nonEmpty(e))) return undefined;
  }
  const parts = designIdentityFingerprintParts({
    ...(value.macrostructure === undefined ? {} : { macrostructure: value.macrostructure }),
    ...(value.themeAxes === undefined ? {} : { themeAxes: value.themeAxes }),
    axes: {
      ...(value.composition === undefined ? {} : { composition: value.composition }),
      ...(value.material === undefined ? {} : { material: value.material }),
    },
  });
  return parts !== undefined && JSON.stringify(parts) === JSON.stringify(value) ? parts : undefined;
};

export const validateDiversificationLog = (value: unknown, at = "diversification log"): DiversificationLog => {
  if (!isRecord(value)) throw new Error(`Invalid ${at}: expected an object.`);
  if (value.schemaVersion !== "1.0") throw new Error(`${at} schemaVersion must be 1.0.`);
  if (value.kind !== "frontend-diversification-log") throw new Error(`${at} kind must be frontend-diversification-log.`);
  if (!nonEmpty(value.derivedAt)) throw new Error(`${at} requires a non-empty derivedAt.`);
  if (value.source !== "verified-run-facts") throw new Error(`${at} source must be verified-run-facts.`);
  if (!Array.isArray(value.entries)) throw new Error(`${at} entries must be an array.`);
  const entries: DiversificationLogEntry[] = value.entries.map((entry, index) => {
    const atEntry = `${at}.entries[${index}]`;
    if (!isRecord(entry)) throw new Error(`${atEntry} must be an object.`);
    if (!nonEmpty(entry.runId) || !nonEmpty(entry.updatedAt) || !nonEmpty(entry.directionDigest)) {
      throw new Error(`${atEntry} requires non-empty runId, updatedAt, and directionDigest.`);
    }
    if (!hasOnlyKeys(entry, entryKeys)) throw new Error(`${atEntry} carries an unknown field.`);
    const identity = entry.identity === undefined ? undefined : canonicalIdentity(entry.identity);
    if (entry.identity !== undefined && identity === undefined) throw new Error(`${atEntry}.identity is not a canonical identity fingerprint.`);
    return { runId: entry.runId, updatedAt: entry.updatedAt, directionDigest: entry.directionDigest, ...(identity === undefined ? {} : { identity }) };
  });
  return { schemaVersion: "1.0", kind: "frontend-diversification-log", derivedAt: value.derivedAt, source: "verified-run-facts", entries };
};

export const readDiversificationLog = async (projectRoot: string): Promise<DiversificationLog | undefined> => {
  try {
    return validateDiversificationLog(JSON.parse(await readFile(diversificationLogPath(projectRoot), "utf8")));
  } catch {
    return undefined;
  }
};

export const writeDiversificationLog = async (projectRoot: string, log: DiversificationLog): Promise<string> => {
  const target = diversificationLogPath(projectRoot);
  const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await writeFile(temporary, `${JSON.stringify(log, null, 2)}\n`, { flag: "wx" });
    await rename(temporary, target);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  return target;
};

export const refreshDiversificationLog = async (
  projectRoot: string,
  verifiedRuns: readonly VerifiedRunDirection[],
  derivedAt = new Date().toISOString(),
): Promise<DiversificationLog> => {
  const log = deriveDiversificationLog(verifiedRuns, derivedAt);
  await writeDiversificationLog(projectRoot, log);
  return log;
};

export const finalizeStrictRunRefreshingDiversificationLog = async (
  projectRoot: string,
  store: { finalizeRun(runId: string): Promise<SkillRunV2>; listVerifiedRuns(): Promise<VerifiedRunDirection[]> },
  runId: string,
): Promise<SkillRunV2> => {
  const run = assertFinalizedVerified(await store.finalizeRun(runId));
  if (run.domain === "frontend") {
    try { await refreshDiversificationLog(projectRoot, await store.listVerifiedRuns()); } catch { /* best-effort */ }
  }
  return run;
};

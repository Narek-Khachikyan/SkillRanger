import { readFile } from "node:fs/promises";
import path from "node:path";
import { packageRoot } from "../../paths.ts";
import type { DesignCapabilityConstraints, DesignCapabilityProfile } from "../../domains/frontend/design/policy-types.ts";
import { exactKeys, isRecord, safeRelativePath } from "./operational.ts";
import { visualRecipeIds } from "./suite.ts";

export type CapabilityMetricsInput = {
  benchmarkVersion: string; candidateId: string; sampleCount: number; meanQuality: number;
  catastrophicFailureRate: number; verificationSuccessRate: number; withinConditionVariance: number;
  meanRepairIterations: number; modelIds: string[]; successfulRecipeIds: string[]; evidencePaths: string[];
};
export type ModelCapabilityRecord = {
  schemaVersion: "1.0"; id: string; benchmarkVersion: string; candidateId: string;
  modelIds: string[]; sampleCount: number; evaluatedAt: string;
  metrics: { meanQuality: number; catastrophicFailureRate: number; verificationSuccessRate: number; withinConditionVariance: number; meanRepairIterations: number };
  profile: DesignCapabilityProfile; constraints: DesignCapabilityConstraints; evidencePaths: string[];
};

const profileFor = (i: Pick<CapabilityMetricsInput, "sampleCount" | "meanQuality" | "catastrophicFailureRate" | "verificationSuccessRate" | "withinConditionVariance" | "meanRepairIterations">): DesignCapabilityProfile =>
  i.sampleCount < 16 || i.catastrophicFailureRate > 0.10 || i.verificationSuccessRate < 0.75 || i.withinConditionVariance > 0.12
    ? "constrained"
    : i.meanQuality >= 0.82 && i.catastrophicFailureRate <= 0.03 && i.verificationSuccessRate >= 0.90 && i.withinConditionVariance <= 0.06 && i.meanRepairIterations <= 1.5
      ? "advanced" : "standard";

const constraints = (profile: DesignCapabilityProfile, id: string, successful: string[]): DesignCapabilityConstraints => ({
  id, profile, maxVariants: profile === "advanced" ? 3 : profile === "standard" ? 2 : 1,
  allowedRecipeIds: profile === "advanced" && visualRecipeIds.every((r) => successful.includes(r)) ? [...visualRecipeIds] : [...new Set(successful)],
  maxCompositionFreedom: profile === "advanced" ? "free" : profile === "standard" ? "recipe-layouts" : "preserve",
  maxPrimitiveFreedom: profile === "advanced" ? "new-primitives" : profile === "standard" ? "local-variants" : "existing-only",
  implementationStrategy: profile === "advanced" ? "free" : profile === "standard" ? "patterns-preferred" : "verified-patterns-only",
});

const validRate = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const assertValid = (r: ModelCapabilityRecord) => {
  const issues = validateCapabilityRecord(r);
  if (issues.length) throw new Error(`Invalid model capability record: ${issues.join("; ")}`);
  return r;
};

export const validateCapabilityRecord = (value: unknown): string[] => {
  if (!isRecord(value)) return ["record must be an object"];
  const issues: string[] = [];
  if (!exactKeys(value, ["schemaVersion", "id", "benchmarkVersion", "candidateId", "modelIds", "sampleCount", "evaluatedAt", "metrics", "profile", "constraints", "evidencePaths"])) issues.push("record has invalid keys");
  if (value.schemaVersion !== "1.0") issues.push("schemaVersion must be 1.0");
  if (typeof value.id !== "string" || !/^[a-z0-9][a-z0-9._-]+$/.test(value.id)) issues.push("id must be a safe non-empty identifier");
  if (value.benchmarkVersion !== "visual-benchmark-v1") issues.push("benchmarkVersion must be visual-benchmark-v1");
  if (!["weak", "medium", "strong", "unknown"].includes(String(value.candidateId))) issues.push("candidateId is invalid");
  if (!Array.isArray(value.modelIds) || !value.modelIds.every((x) => typeof x === "string" && x.trim().length > 0) || new Set(value.modelIds).size !== value.modelIds.length) issues.push("modelIds must contain unique non-empty strings");
  if (value.candidateId === "unknown" && ((value.modelIds as unknown[])?.length !== 0 || value.sampleCount !== 0)) issues.push("unknown candidate must have no model ids or samples");
  if (!Number.isInteger(value.sampleCount) || Number(value.sampleCount) < 0) issues.push("sampleCount must be a non-negative integer");
  if (typeof value.evaluatedAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value.evaluatedAt) || !Number.isFinite(Date.parse(value.evaluatedAt)) || new Date(value.evaluatedAt).toISOString() !== value.evaluatedAt) issues.push("evaluatedAt must be an exact ISO timestamp");
  if (!isRecord(value.metrics) || !exactKeys(value.metrics, ["meanQuality", "catastrophicFailureRate", "verificationSuccessRate", "withinConditionVariance", "meanRepairIterations"])) issues.push("metrics has invalid keys");
  const m = (isRecord(value.metrics) ? value.metrics : {}) as Record<string, unknown>;
  for (const k of ["meanQuality", "catastrophicFailureRate", "verificationSuccessRate", "withinConditionVariance"]) if (!validRate(m[k])) issues.push(`${k} must be finite and between 0 and 1`);
  if (typeof m.meanRepairIterations !== "number" || !Number.isFinite(m.meanRepairIterations) || m.meanRepairIterations < 0) issues.push("meanRepairIterations must be finite and non-negative");
  if (!["constrained", "standard", "advanced"].includes(String(value.profile))) issues.push("profile is invalid");
  if (!isRecord(value.constraints) || !exactKeys(value.constraints, ["id", "profile", "maxVariants", "allowedRecipeIds", "maxCompositionFreedom", "maxPrimitiveFreedom", "implementationStrategy"])) issues.push("constraints has invalid keys");
  const cap = (isRecord(value.constraints) ? value.constraints : {}) as Record<string, unknown>;
  const recipes = cap.allowedRecipeIds;
  if (!Array.isArray(recipes) || !recipes.every((r) => typeof r === "string" && visualRecipeIds.includes(r as typeof visualRecipeIds[number])) || new Set(recipes).size !== recipes.length) issues.push("allowedRecipeIds contains an invalid or duplicate recipe");
  if (!Array.isArray(value.evidencePaths) || !value.evidencePaths.every(safeRelativePath) || new Set(value.evidencePaths).size !== value.evidencePaths.length) issues.push("evidencePaths must be unique safe contained relative paths");
  if (issues.length === 0) {
    const profile = value.profile as DesignCapabilityProfile;
    const expected = constraints(profile, value.id as string, recipes as string[]);
    for (const k of ["id", "profile", "maxVariants", "maxCompositionFreedom", "maxPrimitiveFreedom", "implementationStrategy"] as const) {
      if (cap[k] !== expected[k]) issues.push(`constraints.${k} is inconsistent with profile`);
    }
    if (profileFor({
      sampleCount: value.sampleCount as number, meanQuality: m.meanQuality as number, catastrophicFailureRate: m.catastrophicFailureRate as number,
      verificationSuccessRate: m.verificationSuccessRate as number, withinConditionVariance: m.withinConditionVariance as number, meanRepairIterations: m.meanRepairIterations as number,
    }) !== profile) issues.push("profile is inconsistent with metrics");
  }
  return issues;
};

export const calibrateCapabilityRecord = (input: CapabilityMetricsInput): ModelCapabilityRecord => {
  for (const [k, v] of Object.entries(input)) if (typeof v === "number" && !Number.isFinite(v)) throw new Error(`${k} must be finite`);
  const profile = profileFor(input), id = `${input.benchmarkVersion}-${input.candidateId}-${profile}`;
  return assertValid({
    schemaVersion: "1.0", id, benchmarkVersion: input.benchmarkVersion, candidateId: input.candidateId,
    modelIds: [...input.modelIds], sampleCount: input.sampleCount, evaluatedAt: new Date().toISOString(),
    metrics: { meanQuality: input.meanQuality, catastrophicFailureRate: input.catastrophicFailureRate, verificationSuccessRate: input.verificationSuccessRate, withinConditionVariance: input.withinConditionVariance, meanRepairIterations: input.meanRepairIterations },
    profile, constraints: constraints(profile, id, input.successfulRecipeIds), evidencePaths: [...input.evidencePaths],
  });
};
export const constraintsFromCapabilityRecord = (record: ModelCapabilityRecord): DesignCapabilityConstraints => {
  assertValid(record);
  return { ...record.constraints, allowedRecipeIds: [...(record.constraints.allowedRecipeIds ?? [])] };
};
export const loadCapabilityRecord = async (recordPath = path.join(packageRoot, "domains/frontend/capabilities/default-constrained.json")): Promise<ModelCapabilityRecord> =>
  assertValid(JSON.parse(await readFile(path.resolve(recordPath), "utf8")) as ModelCapabilityRecord);

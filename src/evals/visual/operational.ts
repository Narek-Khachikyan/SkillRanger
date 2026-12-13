import path from "node:path";
import type { VisualBenchmarkRunResult, VisualOperationalEvidence } from "./types.ts";

export const renderedExtension = /\.(png|jpe?g|webp)$/i;
export const digestPattern = /^[a-f0-9]{64}$/;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const exactKeys = (value: Record<string, unknown>, keys: string[]) => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
};

export const contained = (root: string, candidate: string) =>
  candidate === root || candidate.startsWith(`${root}${path.sep}`);

export const safeRelativePath = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !path.isAbsolute(value) &&
  !value.replaceAll("\\", "/").split("/").includes("..") && !/[\0\r\n]/.test(value);

export const isCompleteVisualOperationalEvidence = (value: unknown): value is VisualOperationalEvidence => {
  if (!isRecord(value)) return false;
  return typeof value.hardGateFailed === "boolean" &&
    Number.isInteger(value.criticalFindings) && Number(value.criticalFindings) >= 0 &&
    Number.isInteger(value.repairIterations) && Number(value.repairIterations) >= 0 &&
    ["verified", "failed", "implemented-unverified", "blocked"].includes(String(value.verificationOutcome)) &&
    typeof value.completionClaimed === "boolean";
};

export const isSuccessfulVisualBenchmarkExecution = (
  result: Pick<VisualBenchmarkRunResult, "exitCode" | "signal">,
) => result.exitCode === 0 && result.signal === null;

export const visualBenchmarkExecutionFailureReason = (
  result: Pick<VisualBenchmarkRunResult, "runId" | "exitCode" | "signal">,
): string | undefined => {
  if (isSuccessfulVisualBenchmarkExecution(result)) return undefined;
  const status = [
    result.exitCode === null ? "no exit code" : `exit code ${String(result.exitCode)}`,
    result.signal === null ? undefined : `termination signal ${result.signal}`,
  ].filter((v): v is string => v !== undefined).join(", ");
  return `visual benchmark run ${result.runId} command did not complete successfully (${status}); retained artifacts are non-certifying`;
};

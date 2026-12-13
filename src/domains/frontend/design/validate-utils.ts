import { createHash } from "node:crypto";
import path from "node:path";
import { canonicalizeJson } from "../../../runtime/skill-run/validation.ts";
import type { VerificationFinding } from "../../../runtime/types.ts";

export const digestPattern = /^sha256:[a-f0-9]{64}$/;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const nonEmpty = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "";

export const assertNonEmpty: (value: unknown, label: string) => asserts value is string = (value, label) => {
  if (!nonEmpty(value)) throw new Error(`${label} must be non-empty`);
};

export const isStringArray = (value: unknown, nonEmptyItems = false): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string" && (!nonEmptyItems || entry.trim() !== ""));

export const isNonEmptyStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.every(nonEmpty);

export const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");

export const hasOnlyKeys = (value: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(value).every((key) => keys.includes(key));

export const assertOnlyKeys = (value: object, allowed: readonly string[], label: string) => {
  const unexpected = Object.keys(value).find((key) => !allowed.includes(key));
  if (unexpected) throw new Error(`${label} contains unknown field ${unexpected}`);
};

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const isNonNegNumber = (value: unknown): value is number =>
  isFiniteNumber(value) && value >= 0;

export const isNonNegInt = (value: unknown): value is number =>
  isNonNegNumber(value) && Number.isInteger(value);

export const isUnitScore = (value: unknown): value is number =>
  isFiniteNumber(value) && value >= 0 && value <= 1;

export const sortedUnique = (values: readonly string[]) => [...new Set(values)].sort();

export const sha256Digest = (value: unknown): string =>
  `sha256:${createHash("sha256").update(canonicalizeJson(value), "utf8").digest("hex")}`;

export const hasHardFailure = (findings: readonly VerificationFinding[]) =>
  findings.some(({ gate, severity }) => gate === "hard" && (severity === "critical" || severity === "high"));

export const makeFinding = (
  source: string,
  code: string,
  severity: VerificationFinding["severity"],
  gate: VerificationFinding["gate"],
  message: string,
  remediation: string,
  evidence: string[] = [],
  id = code,
  affectedSurface?: string,
): VerificationFinding => ({
  id,
  code,
  source,
  severity,
  gate,
  message,
  evidence,
  ...(affectedSurface === undefined ? {} : { affectedSurface }),
  remediation,
  autofixable: false,
});

export const assertContainedPath = (root: string, relativePath: string, errorMessage: string) => {
  const resolved = path.resolve(root, relativePath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) throw new Error(errorMessage);
  return resolved;
};

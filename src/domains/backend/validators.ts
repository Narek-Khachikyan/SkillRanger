import type { DomainValidatorProjection, DomainValidatorEvaluator } from "../types.ts";
import { withoutVerifiedRuns, type Result } from "../../runtime/strict/core-validators.ts";
import { isRecord } from "../routing-helpers.ts";

const tryParseJson = (v: unknown): unknown => {
  if (typeof v !== "string") return undefined;
  try { return JSON.parse(v); } catch { return undefined; }
};

const collectTexts = (projection: DomainValidatorProjection, keys: string[]): string[] => {
  const texts: string[] = [];
  const pushFrom = (value: unknown) => {
    if (typeof value === "string") texts.push(value);
    else if (isRecord(value)) {
      for (const k of keys) {
        const v = value[k];
        if (typeof v === "string") texts.push(v);
        if (Array.isArray(v)) texts.push(...v.filter((s): s is string => typeof s === "string"));
      }
      texts.push(JSON.stringify(value));
    } else if (Array.isArray(value)) {
      texts.push(...value.filter((s): s is string => typeof s === "string"));
    }
  };
  pushFrom(projection.verificationInput);
  pushFrom(projection.output);
  if (Array.isArray(projection.sourceReview)) {
    texts.push(...projection.sourceReview.filter((s): s is string => typeof s === "string"));
  }
  return texts;
};

const resolveJsonPointer = (root: unknown, ref: string): unknown => {
  if (!ref.startsWith("#/")) return undefined;
  let cur: unknown = root;
  for (const part of ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"))) {
    if (!isRecord(cur)) return undefined;
    cur = cur[part];
    if (cur === undefined) return undefined;
  }
  return cur;
};

const collectRefs = (value: unknown, out: string[] = []): string[] => {
  if (isRecord(value)) {
    if (typeof value.$ref === "string") out.push(value.$ref);
    for (const v of Object.values(value)) collectRefs(v, out);
  } else if (Array.isArray(value)) {
    for (const v of value) collectRefs(v, out);
  }
  return out;
};

const hasSchema = (value: unknown): boolean =>
  isRecord(value) && (
    value.schema !== undefined ||
    value.$ref !== undefined ||
    (isRecord(value.content) && Object.values(value.content).some((m) => isRecord(m) && (m.schema !== undefined || m.$ref !== undefined)))
  );

const httpMethods = ["get", "post", "put", "delete", "patch", "options", "head", "trace"];

const validateOpenApi = (input: unknown): string | undefined => {
  if (!isRecord(input)) return "api-contract must be a JSON object";
  if (typeof input.openapi !== "string" || !/^3\.\d+\.\d+$/.test(input.openapi)) return "api-contract openapi must be a 3.x version string";
  const info = input.info;
  if (!isRecord(info) || typeof info.title !== "string" || !info.title.trim() || typeof info.version !== "string" || !info.version.trim()) {
    return "api-contract info.title and info.version are required";
  }
  if (!isRecord(input.paths) || Object.keys(input.paths).length === 0) return "api-contract paths must contain at least one route";
  for (const [pathKey, pathItem] of Object.entries(input.paths)) {
    if (!pathKey.startsWith("/")) return `api-contract path ${pathKey} must start with /`;
    if (!isRecord(pathItem)) return `api-contract path ${pathKey} must be an object`;
    let hasOperation = false;
    for (const method of httpMethods) {
      const op = pathItem[method];
      if (op === undefined) continue;
      hasOperation = true;
      if (!isRecord(op)) return `api-contract ${pathKey}.${method} must be an object`;
      if (!isRecord(op.responses) || Object.keys(op.responses).length === 0) return `api-contract ${pathKey}.${method} must declare responses`;
      const hasResponseSchema = Object.values(op.responses).some((resp) =>
        hasSchema(resp) || (isRecord(resp) && isRecord(resp.content) && Object.values(resp.content).some(hasSchema)));
      if (!hasResponseSchema && !hasSchema(op.requestBody)) {
        return `api-contract ${pathKey}.${method} endpoint without schema: operation must declare request/response schema`;
      }
    }
    if (!hasOperation) return `api-contract path ${pathKey} must declare at least one operation`;
  }
  for (const ref of collectRefs(input)) {
    if (!ref.startsWith("#/")) return `api-contract broken $ref ${ref}: only internal #/ refs are supported`;
    if (resolveJsonPointer(input, ref) === undefined) return `api-contract broken $ref ${ref}: target not found`;
  }
  return undefined;
};

const findOpenApiCandidates = (projection: DomainValidatorProjection): unknown[] => {
  const candidates: unknown[] = [];
  for (const src of [projection.verificationInput, projection.output]) {
    if (src === undefined) continue;
    if (isRecord(src) && src.contract !== undefined) {
      candidates.push(src.contract);
      const parsed = tryParseJson(src.contract);
      if (parsed !== undefined) candidates.push(parsed);
    }
    const parsed = tryParseJson(src);
    if (parsed !== undefined) candidates.push(parsed);
    candidates.push(src);
  }
  if (Array.isArray(projection.sourceReview)) {
    for (const item of projection.sourceReview) {
      const parsed = typeof item === "string" ? tryParseJson(item) : item;
      if (isRecord(parsed) && parsed.openapi) candidates.push(parsed);
    }
  }
  return candidates;
};

export const evaluateContractTest = (projection: DomainValidatorProjection): Result => {
  const candidates = findOpenApiCandidates(projection);
  const hasArtifact = projection.artifacts.some((a) => a.kind === "api-contract" || a.kind === "openapi-schema" || a.kind.includes("contract"));
  if (candidates.length === 0) {
    return {
      passed: false,
      message: hasArtifact
        ? "api-contract artifact present but no parsable OpenAPI payload found in verification-input/output."
        : "No api-contract evidence was staged. Provide a valid OpenAPI 3.x contract as verification-input or output.contract.",
    };
  }
  const errors: string[] = [];
  for (const c of candidates) {
    const err = validateOpenApi(c);
    if (err === undefined) return { passed: true };
    errors.push(err);
  }
  return { passed: false, message: errors[0] ?? "api-contract validation failed" };
};

const destructivePatterns: Array<{ re: RegExp; code: string }> = [
  { re: /\bDROP\s+TABLE\b/i, code: "DROP TABLE" },
  { re: /\bDROP\s+COLUMN\b/i, code: "DROP COLUMN" },
  { re: /\bDROP\s+DATABASE\b/i, code: "DROP DATABASE" },
  { re: /\bTRUNCATE\s+TABLE\b/i, code: "TRUNCATE TABLE" },
  { re: /\bDELETE\s+FROM\s+\w+\s*;/i, code: "unbounded DELETE" },
  { re: /\bALTER\s+TABLE\b[^;]*\bDROP\b/i, code: "ALTER TABLE DROP" },
];

const extractDryRun = (projection: DomainValidatorProjection): boolean | undefined => {
  for (const cand of [projection.verificationInput, projection.output]) {
    if (!isRecord(cand)) continue;
    for (const obj of [cand, isRecord(cand.safety) ? cand.safety : undefined]) {
      if (!obj) continue;
      if (typeof obj.dryRun === "boolean") return obj.dryRun;
      if (typeof obj["dry-run"] === "boolean") return obj["dry-run"];
    }
  }
  return undefined;
};

const hasSafeguard = (projection: DomainValidatorProjection, combined: string): boolean => {
  for (const cand of [projection.verificationInput, projection.output]) {
    if (!isRecord(cand)) continue;
    if (cand.safeguard === true || cand.allowDestructive === true || cand.safe === true) return true;
    if (isRecord(cand.safety) && (cand.safety.safeguard === true || cand.safety.allowDestructive === true)) return true;
    if (typeof cand.safeguard === "string" && /safeguard|transaction|backup/i.test(cand.safeguard)) return true;
  }
  return (/\bIF\s+EXISTS\b/i.test(combined) && /\bDROP\b/i.test(combined)) || /safeguard/i.test(combined);
};

export const evaluateMigrationSafety = (projection: DomainValidatorProjection): Result => {
  const candidates = collectTexts(projection, ["sql", "migration", "plan", "statements", "migrations"]);
  if (candidates.length === 0) {
    const hasArtifact = projection.artifacts.some((a) => a.kind.includes("migration"));
    return {
      passed: false,
      message: hasArtifact
        ? "migration-plan artifact present but no textual sql content found for safety analysis."
        : "No migration-plan evidence was staged. Provide migration sql/plan for dry-run safety check.",
    };
  }
  const combined = candidates.join("\n");
  if (extractDryRun(projection) === false && !/no-op|empty|no migration/i.test(combined)) {
    return { passed: false, message: "migration-safety requires dryRun: true for safety check." };
  }
  if (!hasSafeguard(projection, combined)) {
    for (const { re, code } of destructivePatterns) {
      if (re.test(combined)) {
        return { passed: false, message: `migration-safety blocked destructive operation: ${code}. Use safe additive migration with dry-run and safeguard where needed.` };
      }
    }
  }
  if (/(CREATE\s+TABLE|ALTER\s+TABLE|CREATE\s+INDEX|ADD\s+COLUMN|CREATE\s+TYPE|CREATE\s+EXTENSION|ADD\s+CONSTRAINT|\b(INSERT|UPDATE|SELECT|ALTER|ADD|CREATE)\b|no-op|empty|no migration|dry[-\s]?run)/i.test(combined)) {
    return { passed: true };
  }
  return { passed: false, message: "migration-plan does not contain recognizable safe migration statements." };
};

const secretPatterns: Array<{ re: RegExp; code: string }> = [
  { re: /AKIA[0-9A-Z]{16}/, code: "aws-access-key" },
  { re: /ghp_[a-zA-Z0-9]{36,}/, code: "github-pat" },
  { re: /sk_live_[a-zA-Z0-9]{20,}/, code: "stripe-live-key" },
  { re: /-----BEGIN (?:RSA |DSA |EC |OPENSSH )?PRIVATE KEY-----/, code: "private-key" },
  { re: /xox[bpras]-[0-9a-zA-Z-]{10,}/, code: "slack-token" },
  { re: /\b(password|passwd|pwd)\s*[:=]\s*['"][^'"]{4,}['"]/i, code: "hardcoded-password" },
  { re: /\b(api[_-]?key|apikey)\s*[:=]\s*['"][^'"]{8,}['"]/i, code: "hardcoded-api-key" },
  { re: /\b(secret|client_secret)\s*[:=]\s*['"][^'"]{8,}['"]/i, code: "hardcoded-secret" },
  { re: /\.env\b/, code: "dotenv-exposure" },
  { re: /Bearer\s+[A-Za-z0-9\-_]{20,}\.[A-Za-z0-9\-_]{20,}/, code: "bearer-token" },
];

const isEnvVarUsage = (text: string) => /process\.env\.[A-Z_]+|import\.meta\.env\.[A-Z_]+/.test(text);

export const evaluateSecretAudit = (projection: DomainValidatorProjection): Result => {
  const texts = collectTexts(projection, []);
  const hasSourceArtifact = projection.artifacts.some((a) => a.kind === "implementation-diff" || a.kind.includes("source") || a.kind.includes("secret"));
  if (texts.length === 0 && !hasSourceArtifact && projection.artifacts.length === 0) {
    return { passed: false, message: "No source evidence staged for secret-audit. Provide implementation diff or source files for scanning." };
  }
  const combined = texts.join("\n");
  for (const { re, code } of secretPatterns) {
    if (!re.test(combined)) continue;
    if (code.startsWith("hardcoded-")) {
      if (combined.split("\n").some((line) => re.test(line) && !isEnvVarUsage(line))) {
        return { passed: false, message: `secret-audit blocked ${code}: hardcoded credential found. Use process.env indirection.` };
      }
    } else if (code === "dotenv-exposure") {
      if (combined.split("\n").some((line) => /\.env\b/.test(line) && !/\.env\.example/.test(line)) && /[A-Z_]{3,}=['"]?[^'"\s]+['"]?/.test(combined)) {
        return { passed: false, message: "secret-audit blocked dotenv exposure: .env content must not be committed. Use .env.example with placeholders." };
      }
    } else {
      return { passed: false, message: `secret-audit blocked ${code}: credential material detected in staged evidence.` };
    }
  }
  return { passed: true };
};

export const backendValidatorEvaluators: Readonly<Record<string, DomainValidatorEvaluator>> = {
  "backend/contract-test": withoutVerifiedRuns(evaluateContractTest),
  "backend/migration-safety": withoutVerifiedRuns(evaluateMigrationSafety),
  "backend/secret-audit": withoutVerifiedRuns(evaluateSecretAudit),
};

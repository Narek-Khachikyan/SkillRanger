import path from "node:path";
import { isReservedStrictSystemGateId } from "./system-gates.ts";
import { assertValidatorIdSyntax } from "./validator-registry.ts";
import type { ApplicabilityContext, ApplicabilityPredicate, ExecutionContractV2 } from "./types.ts";

const canonicalId = /^[a-z0-9][a-z0-9._-]+\/(?:step|rule|gate)\/[a-z0-9][a-z0-9._-]*$/;
const signalCols = new Set(["projectTypes", "languages", "frameworks", "styling", "testing", "infrastructure"]);
const stepTypes = new Set(["collect", "validate", "implement", "critic", "verify", "repair", "report"]);
const schemaTargets = new Set(["input", "output", "critic-report"]);
const safePath = (v: string) => v.length > 0 && !path.isAbsolute(v) && !v.replace(/\\/g, "/").split("/").includes("..");
const record = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const ownKeys = (v: Record<string, unknown>, allowed: string[], label: string) => {
  const unknown = Object.keys(v).find((k) => !allowed.includes(k));
  if (unknown) throw new Error(`${label} contains unknown property ${unknown}.`);
};
const nonEmpty: (v: unknown, label: string) => asserts v is string = (v, label) => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${label} must be a non-empty string.`);
};

const validatePredicate: (value: unknown, label?: string) => asserts value is ApplicabilityPredicate = (value, label = "applicability") => {
  if (!record(value)) throw new Error(`${label} must be an object.`);
  nonEmpty(value.op, `${label}.op`);
  switch (value.op) {
    case "all":
    case "any":
      ownKeys(value, ["op", "conditions"], label);
      if (!Array.isArray(value.conditions) || value.conditions.length === 0) throw new Error(`${label}.conditions must be non-empty.`);
      value.conditions.forEach((child, i) => validatePredicate(child, `${label}.conditions[${i}]`));
      return;
    case "not":
      ownKeys(value, ["op", "condition"], label);
      validatePredicate(value.condition, `${label}.condition`);
      return;
    case "tag":
      ownKeys(value, ["op", "value"], label);
      nonEmpty(value.value, `${label}.value`);
      return;
    case "signal":
      ownKeys(value, ["op", "collection", "name", "minConfidence"], label);
      if (typeof value.collection !== "string" || !signalCols.has(value.collection)) throw new Error(`${label}.collection is invalid.`);
      nonEmpty(value.name, `${label}.name`);
      if (value.minConfidence !== undefined && (typeof value.minConfidence !== "number" || value.minConfidence < 0 || value.minConfidence > 1)) throw new Error(`${label}.minConfidence must be between 0 and 1.`);
      return;
    case "input":
      ownKeys(value, ["op", "path", "present", "equals"], label);
      nonEmpty(value.path, `${label}.path`);
      if (value.present === undefined && value.equals === undefined) throw new Error(`${label} input predicate needs present or equals.`);
      return;
    default: throw new Error(`${label}.op is not allowlisted.`);
  }
};

export const assertValidExecutionContract: (input: unknown) => asserts input is ExecutionContractV2 = (input) => {
  if (!record(input)) throw new Error("Execution contract must be an object.");
  const req = ["schemaVersion", "skillId", "contractVersion", "inputSchema", "outputSchema", "mustRead", "applicability", "prerequisites", "steps", "rules", "gates", "maxRepairIterations"];
  ownKeys(input, req, "execution contract");
  for (const k of req) if (!Object.hasOwn(input, k)) throw new Error(`Execution contract is missing ${k}.`);
  if (input.schemaVersion !== "2.0") throw new Error("Execution contract schemaVersion must be 2.0.");
  for (const k of ["skillId", "contractVersion", "inputSchema", "outputSchema"] as const) nonEmpty(input[k], k);
  if (!safePath(input.inputSchema as string) || !safePath(input.outputSchema as string)) throw new Error("Execution contract schema paths must be safe relative paths.");
  if (!Array.isArray(input.mustRead) || input.mustRead.length === 0 || !input.mustRead.every((e) => typeof e === "string" && safePath(e))) throw new Error("Execution contract mustRead must contain safe relative paths.");
  if (new Set(input.mustRead).size !== input.mustRead.length || !input.mustRead.includes("SKILL.md")) throw new Error("Execution contract mustRead must uniquely include SKILL.md.");
  validatePredicate(input.applicability);
  if (!Array.isArray(input.prerequisites) || !Array.isArray(input.steps) || input.steps.length === 0 || !Array.isArray(input.rules) || !Array.isArray(input.gates)) throw new Error("Execution contract arrays are incomplete.");

  const prefix = input.skillId as string, ruleIds = new Set<string>(), stepIds = new Set<string>(), gateIds = new Set<string>();
  const claimId = (set: Set<string>, id: string, kind: "rule" | "step" | "gate", label: string) => {
    if (!canonicalId.test(id) || !id.startsWith(`${prefix}/${kind}/`)) throw new Error(`${label} id ${id} is not canonical.`);
    if (kind === "gate" && isReservedStrictSystemGateId(id)) throw new Error(`Gate id ${id} is reserved for a runtime system gate.`);
    if (set.has(id)) throw new Error(`Duplicate ${kind} id ${id}.`);
    set.add(id);
  };
  const checkRuleRefs = (vals: unknown, label: string) => {
    if (!Array.isArray(vals) || !vals.every((e) => typeof e === "string")) throw new Error(`${label} must be an array of rule ids.`);
    const unknown = vals.find((id) => !ruleIds.has(id));
    if (unknown) throw new Error(`${label} references unknown rule ${unknown}.`);
  };
  for (const [i, raw] of input.rules.entries()) {
    if (!record(raw)) throw new Error(`rules[${i}] must be an object.`);
    ownKeys(raw, ["id", "description"], `rules[${i}]`);
    nonEmpty(raw.id, `rules[${i}].id`); nonEmpty(raw.description, `rules[${i}].description`);
    claimId(ruleIds, raw.id, "rule", "Rule");
  }
  for (const [i, raw] of input.steps.entries()) {
    if (!record(raw)) throw new Error(`steps[${i}] must be an object.`);
    ownKeys(raw, ["id", "type", "requiredEvidenceKinds", "ruleIds", "repairable"], `steps[${i}]`);
    nonEmpty(raw.id, `steps[${i}].id`);
    claimId(stepIds, raw.id, "step", "Step");
    if (!stepTypes.has(raw.type as string)) throw new Error(`steps[${i}].type is invalid.`);
    if (!Array.isArray(raw.requiredEvidenceKinds) || !raw.requiredEvidenceKinds.every((k) => typeof k === "string" && k.length > 0)) throw new Error(`steps[${i}].requiredEvidenceKinds is invalid.`);
    checkRuleRefs(raw.ruleIds, `steps[${i}].ruleIds`);
  }
  for (const [i, raw] of input.gates.entries()) {
    if (!record(raw) || !record(raw.evaluator)) throw new Error(`gates[${i}] is invalid.`);
    ownKeys(raw, ["id", "level", "evaluator", "ruleIds"], `gates[${i}]`);
    nonEmpty(raw.id, `gates[${i}].id`);
    claimId(gateIds, raw.id, "gate", "Gate");
    if (raw.level !== "hard" && raw.level !== "advisory") throw new Error(`gates[${i}].level is invalid.`);
    checkRuleRefs(raw.ruleIds, `gates[${i}].ruleIds`);
    const ev = raw.evaluator;
    if (ev.type === "evidence-present") { ownKeys(ev, ["type", "evidenceKind"], `gates[${i}].evaluator`); nonEmpty(ev.evidenceKind, `gates[${i}].evaluator.evidenceKind`); }
    else if (ev.type === "schema-valid") { ownKeys(ev, ["type", "schema"], `gates[${i}].evaluator`); if (!schemaTargets.has(ev.schema as string)) throw new Error(`gates[${i}].evaluator.schema is invalid.`); }
    else if (ev.type === "validator") { ownKeys(ev, ["type", "validatorId"], `gates[${i}].evaluator`); assertValidatorIdSyntax(ev.validatorId, `gates[${i}].evaluator.validatorId`); }
    else throw new Error(`gates[${i}].evaluator.type is not allowlisted.`);
  }
  for (const [i, raw] of input.prerequisites.entries()) {
    if (!record(raw)) throw new Error(`prerequisites[${i}] must be an object.`);
    if (raw.kind === "capability") {
      ownKeys(raw, ["id", "kind", "capability", "requiredStatus"], `prerequisites[${i}]`);
      nonEmpty(raw.id, `prerequisites[${i}].id`); nonEmpty(raw.capability, `prerequisites[${i}].capability`);
      if (raw.requiredStatus !== "ready") throw new Error(`prerequisites[${i}].requiredStatus must be ready.`);
    } else if (raw.kind === "input") {
      ownKeys(raw, ["id", "kind", "path"], `prerequisites[${i}]`);
      nonEmpty(raw.id, `prerequisites[${i}].id`); nonEmpty(raw.path, `prerequisites[${i}].path`);
    } else throw new Error(`prerequisites[${i}].kind is invalid.`);
  }
  if (!Number.isInteger(input.maxRepairIterations) || (input.maxRepairIterations as number) < 1 || (input.maxRepairIterations as number) > 5) throw new Error("maxRepairIterations must be an integer from 1 to 5.");
};

export const evaluateApplicability = (predicate: ApplicabilityPredicate, context: ApplicabilityContext): boolean => {
  switch (predicate.op) {
    case "all": return predicate.conditions.every((c) => evaluateApplicability(c, context));
    case "any": return predicate.conditions.some((c) => evaluateApplicability(c, context));
    case "not": return !evaluateApplicability(predicate.condition, context);
    case "tag": return context.fingerprint.tags.includes(predicate.value);
    case "signal": {
      const col = context.fingerprint[predicate.collection] as Array<{ name?: string; type?: string; confidence: number }>;
      return col.some((s) => (s.name ?? s.type) === predicate.name && s.confidence >= (predicate.minConfidence ?? 0));
    }
    case "input": {
      const val = predicate.path.split(".").reduce<unknown>((v, k) => (record(v) ? v[k] : undefined), context.input);
      return (predicate.equals === undefined || val === predicate.equals) && (predicate.present === undefined || predicate.present === (val !== undefined && val !== null));
    }
  }
};

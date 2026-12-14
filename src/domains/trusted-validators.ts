import { getDomainPack, listDomainPacks, parseValidatorId, resolveDomainPackForSkill } from "./registry.ts";
import { coreValidatorEvaluators, coreValidatorIds, type ValidatorEvaluationContext, type ValidatorEvaluator } from "../runtime/strict/core-validators.ts";
import { referencedValidatorIds, TrustedValidatorRegistry, type TrustedValidatorRegistryResolver } from "../runtime/strict/validator-registry.ts";
import { StrictSkillRunError, type ExecutionContractV2, type SkillLedger, type SkillRunV2, type StrictSkillSelection } from "../runtime/strict/types.ts";
import type { DomainValidatorEvaluator, DomainValidatorProjection } from "./types.ts";

const coreValidatorIdSet = new Set<string>(coreValidatorIds);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const adaptDomainEvaluator = (validatorId: string, evaluator: DomainValidatorEvaluator): ValidatorEvaluator => Object.assign((ctx: ValidatorEvaluationContext) => {
  if (ctx.gateId === undefined) return { passed: false, message: `Validator ${validatorId} requires a gate id to evaluate.` };
  const projection: DomainValidatorProjection = {
    gateId: ctx.gateId, validatorId, skillId: ctx.ledger.skillId, artifacts: ctx.artifacts,
    ...(isRecord(ctx.ledger.input) && ctx.ledger.input.brief !== undefined ? { input: { brief: ctx.ledger.input.brief } } : {}),
    ...(ctx.output === undefined ? {} : { output: ctx.output }),
    ...(ctx.verificationInput === undefined ? {} : { verificationInput: ctx.verificationInput }),
    ...(ctx.sourceReview === undefined ? {} : { sourceReview: ctx.sourceReview }),
    ...(ctx.direction === undefined ? {} : { direction: ctx.direction }),
    ...(ctx.verifiedRuns === undefined ? {} : { verifiedRuns: ctx.verifiedRuns }),
    ...(ctx.diversificationCount === undefined ? {} : { diversificationCount: ctx.diversificationCount }),
    ...(ctx.ledger.verificationReports.length === 0 ? {} : { verificationReports: ctx.ledger.verificationReports }),
  };
  return evaluator(projection);
}, { needsVerifiedRuns: evaluator.needsVerifiedRuns });

export const buildTrustedValidatorRegistry = (ledgers: readonly Pick<SkillLedger, "skillId">[]): TrustedValidatorRegistry => {
  const domains = new Set<string>();
  for (const l of ledgers) { const p = resolveDomainPackForSkill(l.skillId); if (p) domains.add(p.manifest.id); }
  const declaredIds = new Set<string>([...coreValidatorIds]);
  const evaluators: Record<string, ValidatorEvaluator> = { ...coreValidatorEvaluators };
  for (const domain of [...domains].sort()) {
    const pack = getDomainPack(domain);
    if (!pack) continue;
    for (const id of (pack.validators ?? []).slice().sort()) {
      declaredIds.add(id);
      const ev = pack.validatorEvaluators?.[id];
      if (ev) evaluators[id] = adaptDomainEvaluator(id, ev);
    }
  }
  return TrustedValidatorRegistry.fromSources({ declaredIds: [...declaredIds], evaluators });
};

function ownershipFail(validatorId: string, skillId: string, message: string): never {
  throw new StrictSkillRunError("strict-contract-missing", message, { reason: "validator-ownership", skillId, validatorId });
}

export const validateValidatorOwnership = ({ validatorId, registry, skillId, skillDomain }: {
  validatorId: string; registry: TrustedValidatorRegistry; skillId: string; skillDomain?: string;
}): void => {
  const parsed = parseValidatorId(validatorId);
  if (!parsed) ownershipFail(validatorId, skillId, `Validator ${validatorId} is not a syntactically valid core/<name> or <domain>/<name> id.`);
  if (parsed.owner === "core") {
    if (!coreValidatorIdSet.has(validatorId)) ownershipFail(validatorId, skillId, `Core validator ${validatorId} is not part of the trusted runtime catalog.`);
    return;
  }
  if (!registry.has(validatorId)) ownershipFail(validatorId, skillId, `Validator ${validatorId} is not owned by a selected domain pack.`);
  if (skillDomain === undefined) ownershipFail(validatorId, skillId, `Validator ${validatorId} belongs to domain ${parsed.owner}, but ${skillId} is not owned by any domain.`);
  if (parsed.owner !== skillDomain) ownershipFail(validatorId, skillId, `Validator ${validatorId} belongs to domain ${parsed.owner}, not ${skillDomain}.`);
  if (registry.resolveValidator(validatorId) === undefined) ownershipFail(validatorId, skillId, `Trusted validator implementation ${validatorId} is unavailable.`);
};

const assertOwnership = (entries: readonly { skillId: string; contract: ExecutionContractV2 }[]): TrustedValidatorRegistry => {
  const registry = buildTrustedValidatorRegistry(entries);
  for (const entry of entries) {
    const skillDomain = resolveDomainPackForSkill(entry.skillId)?.manifest.id;
    for (const validatorId of referencedValidatorIds(entry.contract)) {
      validateValidatorOwnership({ validatorId, registry, skillId: entry.skillId, skillDomain });
    }
  }
  return registry;
};

export const assertSelectionsTrustedValidatorOwnership = (selections: readonly StrictSkillSelection[]): TrustedValidatorRegistry => assertOwnership(selections);
export const assertRunTrustedValidatorOwnership = (run: SkillRunV2): TrustedValidatorRegistry => assertOwnership(run.skillLedgers);
export const resolveRunTrustedValidatorRegistry: TrustedValidatorRegistryResolver = (run) => buildTrustedValidatorRegistry(run.skillLedgers);

export const assertBundledContractValidatorOwnership = (contract: ExecutionContractV2): void => {
  const catalog = new Set<string>([...coreValidatorIds, ...listDomainPacks().flatMap((p) => p.validators ?? [])]);
  for (const vid of referencedValidatorIds(contract)) {
    const parsed = parseValidatorId(vid);
    if (!parsed) throw new Error(`Gate validator ${vid} is not a syntactically valid core/<name> or <domain>/<name> id.`);
    if (parsed.owner === "core" && !coreValidatorIdSet.has(vid)) throw new Error(`Gate validator ${vid} is not a registered core validator.`);
    if (parsed.owner !== "core" && !catalog.has(vid)) throw new Error(`Gate validator ${vid} is not registered by a bundled domain pack.`);
  }
};

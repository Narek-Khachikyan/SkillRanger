import { coreValidatorEvaluators, type ValidatorEvaluator } from "./core-validators.ts";
import { parseValidatorId } from "./validator-id.ts";
import { StrictSkillRunError, type ExecutionContractV2, type SkillRunV2 } from "./types.ts";

export { coreValidatorIds } from "./core-validators.ts";
export { parseValidatorId } from "./validator-id.ts";

export const assertValidatorIdSyntax: (id: unknown, label?: string) => asserts id is string = (id, label = "validatorId") => {
  if (typeof id !== "string" || parseValidatorId(id) === undefined) throw new Error(`${label} must be a syntactically valid core/<name> or <domain>/<name> id.`);
};

export const referencedValidatorIds = (contract: Pick<ExecutionContractV2, "gates">): string[] =>
  contract.gates.filter(({ evaluator }) => evaluator.type === "validator").map(({ evaluator }) => (evaluator as { type: "validator"; validatorId: string }).validatorId);

export type TrustedValidatorRegistrySources = { declaredIds: readonly string[]; evaluators: Readonly<Record<string, ValidatorEvaluator>> };

const assertValidIds = (ids: Iterable<string>) => {
  const out = new Set<string>();
  for (const id of ids) {
    if (parseValidatorId(id) === undefined) throw new Error(`Validator id ${id} is not syntactically valid.`);
    out.add(id);
  }
  return out;
};

export class TrustedValidatorRegistry {
  private readonly declared: ReadonlySet<string>;
  private readonly evaluators: Readonly<Record<string, ValidatorEvaluator>>;
  private constructor(declared: ReadonlySet<string>, evaluators: Readonly<Record<string, ValidatorEvaluator>>) {
    this.declared = declared; this.evaluators = evaluators;
  }

  static fromSources(sources: TrustedValidatorRegistrySources): TrustedValidatorRegistry {
    const declared = assertValidIds(sources.declaredIds);
    assertValidIds(Object.keys(sources.evaluators));
    return new TrustedValidatorRegistry(declared, { ...sources.evaluators });
  }

  static fromIds(ids: Iterable<string>): TrustedValidatorRegistry {
    const declared = assertValidIds(ids);
    const evaluators: Record<string, ValidatorEvaluator> = {};
    for (const id of declared) if (coreValidatorEvaluators[id]) evaluators[id] = coreValidatorEvaluators[id];
    return new TrustedValidatorRegistry(declared, evaluators);
  }

  has = (id: string) => this.declared.has(id);
  ownerOf = (id: string) => parseValidatorId(id)?.owner;
  resolveValidator = (id: string) => (this.declared.has(id) ? this.evaluators[id] : undefined);
  needsVerifiedRuns(contract: ExecutionContractV2): boolean {
    return referencedValidatorIds(contract).some((id) => {
      const evaluator = this.resolveValidator(id);
      return evaluator !== undefined && evaluator.needsVerifiedRuns !== false;
    });
  }
  domainIds = () => [...new Set([...this.declared].map((id) => parseValidatorId(id)!.owner))].sort();
  get size(): number { return this.declared.size; }
}

export type TrustedValidatorRegistryResolver = (run: SkillRunV2) => TrustedValidatorRegistry;
let registeredResolver: TrustedValidatorRegistryResolver | undefined;
export const registerTrustedValidatorRegistryResolver = (resolver: TrustedValidatorRegistryResolver): void => { registeredResolver = resolver; };
export const resolveTrustedValidatorRegistry: TrustedValidatorRegistryResolver = (run) => {
  if (!registeredResolver) throw new StrictSkillRunError("run-integrity", "The trusted validator registry resolver is not registered.");
  return registeredResolver(run);
};

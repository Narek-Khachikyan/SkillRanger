import type { RouterClarificationQuestion } from "./continuation.ts";
import type { RouterSkillRole } from "./types.ts";
import { canonical } from "./canonical.ts";

export type NominationRole = Exclude<RouterSkillRole, "environment" | "agent-context">;
export type NominatedPrimaryEligibilityFacts = { skillId: string; primaryRoleEligible: boolean; baseRejectionReason?: string };
export const explicitSkillChoiceReasonCode = (baseRejectionReason: string): `explicit-skill-choice-${string}` =>
  `explicit-skill-choice-${baseRejectionReason}`;

export type ResolvedNomination = {
  requiredPrimarySkillId?: string;
  nominationOrder: readonly string[];
  primaryNominationOrder: readonly string[];
  nominatedSkillIds: readonly string[];
  nominatedPrimarySkillIds: readonly string[];
  nominatedRoles: ReadonlyMap<string, NominationRole>;
};

export const resolveNomination = (input: {
  explicitSkillId?: string;
  selectedNominationPrimary?: string;
  declaredNominations?: readonly { skillId: string; role: NominationRole }[];
}): ResolvedNomination | undefined => {
  const declared = input.declaredNominations ?? [];
  if (!declared.length && input.explicitSkillId === undefined) return undefined;
  const selectedPrimary = input.selectedNominationPrimary === undefined ? undefined : canonical(input.selectedNominationPrimary);
  if (selectedPrimary !== undefined && !declared.some(({ skillId }) => canonical(skillId) === selectedPrimary)) return undefined;
  const requiredPrimarySkillId = input.explicitSkillId ?? input.selectedNominationPrimary;
  const declaredIds = declared.map(({ skillId }) => skillId);
  const declaredPrimaryIds = declared.filter(({ role }) => role === "primary").map(({ skillId }) => skillId);
  const moveFirst = (ids: readonly string[]) => requiredPrimarySkillId ? [requiredPrimarySkillId, ...ids.filter((id) => id !== requiredPrimarySkillId)] : [...ids];
  const nominatedRoles = new Map<string, NominationRole>(declared.map(({ skillId, role }) => [skillId, role]));
  if (input.explicitSkillId !== undefined) nominatedRoles.set(input.explicitSkillId, "primary");
  const primaryNominationOrder = moveFirst(declaredPrimaryIds);
  return {
    ...(requiredPrimarySkillId ? { requiredPrimarySkillId } : {}),
    nominationOrder: moveFirst(declaredIds),
    primaryNominationOrder,
    nominatedSkillIds: [...new Set([...(requiredPrimarySkillId ? [requiredPrimarySkillId] : []), ...declaredIds])],
    nominatedPrimarySkillIds: [...new Set(primaryNominationOrder)],
    nominatedRoles,
  };
};

export type PrimaryArbitrationDecision =
  | { kind: "explicit-choice-blocked"; reasonCode: `explicit-skill-choice-${string}`; baseRejectionReason: string }
  | { kind: "explicit-choice-stands"; skillId: string; primaryOrder: readonly string[] }
  | { kind: "ordered-nominations"; primaryOrder: readonly string[] }
  | { kind: "deterministic-fallback" };

export const resolvePrimaryArbitration = (input: {
  explicitSkillId?: string;
  eligibilityFacts: NominatedPrimaryEligibilityFacts[];
  primaryNominationOrder: readonly string[];
}): PrimaryArbitrationDecision => {
  const explicitId = input.explicitSkillId ? canonical(input.explicitSkillId) : undefined;
  const factsById = new Map(input.eligibilityFacts.map((f) => [canonical(f.skillId), f]));
  if (explicitId) {
    const fact = factsById.get(explicitId);
    if (!fact?.primaryRoleEligible) {
      const baseRejectionReason = fact?.baseRejectionReason ?? "ineligible";
      return { kind: "explicit-choice-blocked", reasonCode: explicitSkillChoiceReasonCode(baseRejectionReason), baseRejectionReason };
    }
  }
  const seen = new Set<string>();
  const orderedIds: string[] = [];
  for (const rawId of input.primaryNominationOrder) {
    const id = canonical(rawId);
    if (seen.has(id) || id === explicitId) continue;
    seen.add(id);
    const fact = factsById.get(id);
    if (fact?.primaryRoleEligible) orderedIds.push(fact.skillId);
  }
  if (explicitId) return { kind: "explicit-choice-stands", skillId: explicitId, primaryOrder: [explicitId, ...orderedIds] };
  return orderedIds.length ? { kind: "ordered-nominations", primaryOrder: orderedIds } : { kind: "deterministic-fallback" };
};

export const primarySkillAmbiguityQuestionId = "primary-skill" as const;
export const primarySkillAmbiguityQuestionText = "Which nominated skill should be the primary workflow?" as const;

export type DeclaredPrimarySkillAmbiguity =
  | { kind: "no-ambiguity" }
  | { kind: "ambiguity-ineligible"; ineligibleSkillIds: string[] }
  | { kind: "ambiguity-eligible"; skillIds: string[] };

export const resolveDeclaredPrimarySkillAmbiguity = (input: {
  declaredAmbiguityIds: readonly string[];
  explicitSkillId?: string;
  eligibilityFacts: NominatedPrimaryEligibilityFacts[];
}): DeclaredPrimarySkillAmbiguity => {
  if (!input.declaredAmbiguityIds.length || input.explicitSkillId !== undefined) return { kind: "no-ambiguity" };
  const eligibleIds = new Set(input.eligibilityFacts.filter(({ primaryRoleEligible }) => primaryRoleEligible).map(({ skillId }) => canonical(skillId)));
  const ineligibleSkillIds = [...new Set(input.declaredAmbiguityIds.filter((id) => !eligibleIds.has(canonical(id))))];
  return ineligibleSkillIds.length
    ? { kind: "ambiguity-ineligible", ineligibleSkillIds }
    : { kind: "ambiguity-eligible", skillIds: [...new Set(input.declaredAmbiguityIds)] };
};

export const primarySkillAmbiguityQuestionFor = (input: {
  skillIds: readonly string[];
  displayNameFor: (skillId: string) => string | undefined;
}): RouterClarificationQuestion => ({
  id: primarySkillAmbiguityQuestionId,
  text: primarySkillAmbiguityQuestionText,
  options: input.skillIds.map((skillId) => ({ value: skillId, label: input.displayNameFor(skillId) ?? skillId })),
});

export type PrimarySkillAmbiguityAnswer =
  | { kind: "selected-primary"; skillId: string }
  | { kind: "not-a-declared-option" };

export const applyPrimarySkillAmbiguityAnswer = (input: {
  answer?: string;
  eligibleSkillIds: readonly string[];
}): PrimarySkillAmbiguityAnswer => {
  if (input.answer === undefined) return { kind: "not-a-declared-option" };
  const skillId = canonical(input.answer);
  return input.eligibleSkillIds.some((id) => canonical(id) === skillId)
    ? { kind: "selected-primary", skillId }
    : { kind: "not-a-declared-option" };
};

export type DeclaredPrimarySkillClarification =
  | { kind: "no-clarification" }
  | { kind: "ambiguity-ineligible"; ineligibleSkillIds: string[] }
  | { kind: "clarification-required"; question: RouterClarificationQuestion; eligibleSkillIds: string[] }
  | { kind: "answer-accepted"; selectedPrimarySkillId: string; resolvedNomination: ResolvedNomination }
  | { kind: "answer-invalid" };

export const resolveDeclaredPrimarySkillClarification = (input: {
  declaredAmbiguityIds: readonly string[];
  explicitSkillId?: string;
  eligibilityFacts: NominatedPrimaryEligibilityFacts[];
  declaredNominations?: readonly { skillId: string; role: NominationRole }[];
  answer?: string;
  displayNameFor: (skillId: string) => string | undefined;
}): DeclaredPrimarySkillClarification => {
  const declared = resolveDeclaredPrimarySkillAmbiguity(input);
  if (declared.kind === "no-ambiguity") return { kind: "no-clarification" };
  if (declared.kind === "ambiguity-ineligible") return declared;
  const question = primarySkillAmbiguityQuestionFor({ skillIds: declared.skillIds, displayNameFor: input.displayNameFor });
  if (input.answer === undefined) return { kind: "clarification-required", question, eligibleSkillIds: declared.skillIds };
  const applied = applyPrimarySkillAmbiguityAnswer({ answer: input.answer, eligibleSkillIds: declared.skillIds });
  if (applied.kind === "not-a-declared-option") return { kind: "answer-invalid" };
  const resolvedNomination = resolveNomination({
    explicitSkillId: input.explicitSkillId,
    selectedNominationPrimary: applied.skillId,
    declaredNominations: input.declaredNominations,
  });
  return resolvedNomination ? { kind: "answer-accepted", selectedPrimarySkillId: applied.skillId, resolvedNomination } : { kind: "answer-invalid" };
};

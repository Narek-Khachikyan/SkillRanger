import { actionCompatibilityScore } from "./action-compatibility.ts";
import type { TaskAnalyzerSkillMetadata } from "./analyzer.ts";
import type { RoutingContext } from "./context.ts";
import type { CanonicalRequirement } from "./requirements.ts";
import type { TaskAction } from "./types.ts";
import { canonical } from "./canonical.ts";

export const actionRequirementCovered = (requested: TaskAction, skillActions: TaskAction[]) =>
  skillActions.some((s) => s === requested || actionCompatibilityScore(requested, s) >= 0.85);

export type RequirementCoverage = {
  covered: CanonicalRequirement[]; uncovered: CanonicalRequirement[];
  coveredWeight: number; totalWeight: number; ratio: number; reasonCodes: string[];
};

export const requirementKey = (r: Pick<CanonicalRequirement, "kind" | "id">) => `${r.kind}:${canonical(r.id)}`;
export const effectiveRequirementWeight = (r: CanonicalRequirement) => {
  if (!Number.isFinite(r.baseWeight) || !Number.isFinite(r.confidence) || r.baseWeight < 0 || r.confidence < 0) {
    throw new TypeError("requirement-weight-invalid");
  }
  return r.baseWeight * r.confidence;
};

const classOrder = { explicit: 0, inferred: 1, context: 2 } as const;

export const dedupeRequirements = (requirements: CanonicalRequirement[]) => {
  const byKey = new Map<string, CanonicalRequirement>();
  for (const r of requirements) {
    const w = effectiveRequirementWeight(r);
    const key = requirementKey(r);
    const cur = byKey.get(key);
    if (!cur || classOrder[r.requirementClass] < classOrder[cur.requirementClass] ||
      (r.requirementClass === cur.requirementClass && w > effectiveRequirementWeight(cur))) {
      byKey.set(key, r);
    }
  }
  return [...byKey.values()].sort((a, b) => requirementKey(a).localeCompare(requirementKey(b)));
};

const requirementCovered = (r: CanonicalRequirement, skill: TaskAnalyzerSkillMetadata, ctx?: RoutingContext) => {
  if (r.kind === "action") return actionRequirementCovered(r.id as TaskAction, skill.actions);
  if (r.kind === "intent") {
    const ids = new Set([canonical(r.id), ...skill.domains.flatMap((d) => (ctx?.domains.get(d)?.intentMappings.get(r.id)?.skillIntentIds ?? []).map(canonical))]);
    return skill.intentTags.some((id) => ids.has(canonical(id)));
  }
  const list = r.kind === "artifact" ? skill.artifactTypes : r.kind === "technology" ? skill.technologyTags : skill.qualityGoals;
  return list.some((id) => canonical(id) === canonical(r.id));
};

export const calculateRequirementCoverage = (input: {
  requirements: CanonicalRequirement[]; skill: TaskAnalyzerSkillMetadata; routingContext?: RoutingContext;
}): RequirementCoverage => {
  const reqs = dedupeRequirements(input.requirements);
  const covered: CanonicalRequirement[] = [], uncovered: CanonicalRequirement[] = [];
  let coveredWeight = 0, totalWeight = 0;
  for (const r of reqs) {
    const w = effectiveRequirementWeight(r);
    totalWeight += w;
    if (requirementCovered(r, input.skill, input.routingContext)) { covered.push(r); coveredWeight += w; }
    else uncovered.push(r);
  }
  return {
    covered, uncovered, coveredWeight, totalWeight,
    ratio: totalWeight === 0 ? 0 : coveredWeight / totalWeight,
    reasonCodes: covered.map((r) => `coverage:${r.kind}:${r.id}`),
  };
};

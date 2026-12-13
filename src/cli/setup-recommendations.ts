import type { SetupAgentType } from "../installers/agents.ts";
import type { Recommendation } from "../types.ts";

export type SetupTargetRecommendations = Readonly<{ targetAgent: SetupAgentType; recommendations: Recommendation[] }>;

export const summarizeSetupRecommendations = (sets: SetupTargetRecommendations[]) => {
  const bestBySkillId = new Map<string, Recommendation>();
  const targetsBySkillId = new Map<string, SetupAgentType[]>();
  for (const { targetAgent, recommendations } of sets) {
    for (const rec of recommendations) {
      const current = bestBySkillId.get(rec.skillId);
      if (!current || rec.score > current.score) bestBySkillId.set(rec.skillId, rec);
      const targets = targetsBySkillId.get(rec.skillId) ?? [];
      if (!targets.includes(targetAgent)) targets.push(targetAgent);
      targetsBySkillId.set(rec.skillId, targets);
    }
  }
  return {
    recommendations: [...bestBySkillId.values()].sort((l, r) => r.score - l.score || l.skillId.localeCompare(r.skillId)),
    targetsBySkillId,
    targetsWithoutRecommendations: sets.filter(({ recommendations }) => recommendations.length === 0).map(({ targetAgent }) => targetAgent),
  };
};

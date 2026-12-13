import type { ProjectFingerprint, Recommendation, RegistrySkill, SkillLane } from "../types.ts";

export type SkillFeatureVector = {
  skill: RegistrySkill;
  targetAgent: string;
  lane: SkillLane;
  hasUserIntent: boolean;
  fingerprintAgentContextPresent: boolean;
  stackMatch: number;
  userIntentMatch: number;
  qualityScore: number;
  effectiveQualityScore: number;
  securityScore: number;
  freshnessScore: number;
  compatibilityScore: number;
  duplicatePenalty: number;
  evaluationPenalty: number;
  laneAdjustment: number;
  skillAdjustment: number;
  verification: Recommendation["verification"];
  hasEvaluationEvidence: boolean;
  matchedStackTags: string[];
};

export type SharedScoreFeatures = Pick<SkillFeatureVector,
  | "stackMatch" | "userIntentMatch" | "effectiveQualityScore" | "securityScore"
  | "freshnessScore" | "compatibilityScore" | "duplicatePenalty" | "evaluationPenalty"
  | "laneAdjustment" | "skillAdjustment"
>;

export type BuildSkillFeatureVectorInput = {
  fingerprint: ProjectFingerprint;
  skill: RegistrySkill;
  targetAgent: string;
  userIntent?: string;
  hostCapabilities?: Iterable<string>;
  routingDate: string;
  lane: SkillLane;
  laneAdjustment?: number;
  skillAdjustment?: number;
};

const clamp = (v: number) => Math.max(0, Math.min(1, v));
const rounded = (v: number) => Number(v.toFixed(3));

export const scoreSharedFeatures = (f: SharedScoreFeatures) =>
  rounded(clamp(
    0.3 * f.stackMatch + 0.2 * f.userIntentMatch + 0.15 * f.effectiveQualityScore +
    0.15 * f.securityScore + 0.08 * f.freshnessScore + 0.07 * f.compatibilityScore -
    0.02 * f.duplicatePenalty - f.evaluationPenalty + f.laneAdjustment + f.skillAdjustment,
  ));

const tokenize = (input: string) =>
  new Set(input.toLowerCase().split(/[^\p{L}\p{N}+.#-]+/u).map((p) => p.trim().replace(/^[.,:;!?()[\]{}"']+|[.,:;!?()[\]{}"']+$/g, "")).filter(Boolean));

const overlapScore = (left: string[], right: string[]) => {
  if (right.length === 0) return 0;
  const set = new Set(left.map((s) => s.toLowerCase()));
  return right.filter((s) => set.has(s.toLowerCase())).length / right.length;
};

export const scoreFreshness = (date: string | undefined, routingDate: string) => {
  if (!date) return 0.5;
  const reviewed = Date.parse(date);
  const routed = Date.parse(`${routingDate}T00:00:00.000Z`);
  if (Number.isNaN(reviewed) || Number.isNaN(routed)) return 0.5;
  const ageDays = (routed - reviewed) / 86_400_000;
  return ageDays <= 180 ? 1 : ageDays <= 540 ? 0.75 : 0.45;
};

export const orderScoredCandidates = <T>(
  candidates: T[],
  score: (c: T) => number,
  identity: (c: T) => string,
  quality: (c: T) => number = () => 0,
) => [...candidates].sort((a, b) => score(b) - score(a) || quality(b) - quality(a) || identity(a).localeCompare(identity(b)));

const intentScore = (skill: RegistrySkill, intent?: string) => {
  if (!intent) return 0.5;
  const tokens = tokenize(intent);
  if (tokens.size === 0) return 0.5;
  const m = skill.manifest;
  const idT = tokenize([m.id, m.name, m.displayName].join(" "));
  const taskT = tokenize(m.taskTags.join(" "));
  const stackT = tokenize(m.stackTags.join(" "));
  const descT = tokenize(m.description);
  let score = 0;
  for (const t of tokens) {
    score += idT.has(t) ? 1 : taskT.has(t) ? 0.55 : stackT.has(t) ? 0.45 : descT.has(t) ? 0.25 : 0;
  }
  return score / tokens.size;
};

const compatScores: Record<string, number> = { native: 1, packageable: 0.65, convertible: 0.45 };
const compatibilityScore = (skill: RegistrySkill, targetAgent: string) => {
  const c = skill.manifest.compatibility?.[targetAgent];
  return c ? (compatScores[c.level] ?? 0) : (skill.manifest.supportedAgents.includes(targetAgent) ? 1 : 0);
};

const verificationFor = (skill: RegistrySkill, hostCaps: Set<string>) => {
  const v = skill.manifest.verification;
  if (!v) return { status: "ready" as const, missingCapabilities: [] };
  const missingCapabilities = v.requiredCapabilities.filter((c) => !hostCaps.has(c));
  return { status: missingCapabilities.length === 0 ? "ready" as const : v.fallback, missingCapabilities };
};

const evalConf: Record<string, number> = { curated: 1, "task-eval": 0.7 };
const evalPen: Record<string, number> = { curated: 0, "task-eval": 0.01, "trigger-eval": 0.02, "real-project-smoke": 0.02 };

const effectiveQualityScore = (skill: RegistrySkill) => {
  const status = skill.manifest.evaluation?.status ?? "none";
  const adj = 0.5 + (clamp(skill.manifest.qualityScore) - 0.5) * (evalConf[status] ?? 0.25);
  const bench = skill.manifest.evaluation?.score;
  return clamp((status === "task-eval" || status === "curated") && bench !== undefined ? (adj + bench) / 2 : adj);
};

export const buildSkillFeatureVector = (input: BuildSkillFeatureVectorInput): SkillFeatureVector => {
  const hostCaps = new Set([...(input.hostCapabilities ?? [])].map((c) => c.toLowerCase()));
  const m = input.skill.manifest;
  return {
    skill: input.skill,
    targetAgent: input.targetAgent,
    lane: input.lane,
    hasUserIntent: Boolean(input.userIntent),
    fingerprintAgentContextPresent: input.fingerprint.agentContext.codexSkills.present,
    stackMatch: overlapScore(input.fingerprint.tags, m.stackTags),
    userIntentMatch: intentScore(input.skill, input.userIntent),
    qualityScore: clamp(m.qualityScore),
    effectiveQualityScore: effectiveQualityScore(input.skill),
    securityScore: clamp(m.securityScore),
    freshnessScore: scoreFreshness(m.freshness?.lastReviewedAt, input.routingDate),
    compatibilityScore: compatibilityScore(input.skill, input.targetAgent),
    duplicatePenalty: input.fingerprint.agentContext.codexSkills.present && m.supportedAgents.includes("codex") ? 0.2 : 0,
    evaluationPenalty: evalPen[m.evaluation?.status ?? "none"] ?? 0.03,
    laneAdjustment: input.laneAdjustment ?? 0,
    skillAdjustment: input.skillAdjustment ?? 0,
    verification: verificationFor(input.skill, hostCaps),
    hasEvaluationEvidence: m.evaluation?.status === "curated",
    matchedStackTags: m.stackTags.filter((tag) => input.fingerprint.tags.includes(tag)),
  };
};

export const scoreSkillCandidate = (f: SkillFeatureVector): Recommendation => {
  const score = scoreSharedFeatures(f);
  const m = f.skill.manifest;
  const reasons = m.stackTags.filter((t) => f.matchedStackTags.includes(t)).map((t) => `${t} detected`);
  if (f.compatibilityScore === 1) reasons.push(`supports ${f.targetAgent}`);
  if (f.hasUserIntent && f.userIntentMatch > 0.7) reasons.push("matches user intent");
  if (f.skillAdjustment > 0) reasons.push("specialized intent boost");
  if (f.laneAdjustment > 0) reasons.push(`${f.lane} lane matches ${f.hasUserIntent ? "intent" : "detected stack"}`);
  if (f.verification.missingCapabilities.length > 0) reasons.push(`verified completion needs ${f.verification.missingCapabilities.join(", ")}`);
  if (!f.hasEvaluationEvidence) reasons.push("evaluation evidence missing; ranking penalty applied");
  if (m.riskLevel === "low") reasons.push("low-risk instruction-only skill");
  if (!f.fingerprintAgentContextPresent) reasons.push("no similar repo-local skill directory detected");

  return {
    skillId: m.id,
    displayName: m.displayName,
    lane: f.lane,
    category: m.routing?.category,
    score: rounded(score),
    scoreBreakdown: {
      stackMatch: rounded(f.stackMatch), userIntentMatch: rounded(f.userIntentMatch),
      qualityScore: rounded(f.qualityScore), effectiveQualityScore: rounded(f.effectiveQualityScore),
      securityScore: rounded(f.securityScore), freshnessScore: rounded(f.freshnessScore),
      compatibilityScore: rounded(f.compatibilityScore), duplicatePenalty: rounded(f.duplicatePenalty),
      evaluationPenalty: rounded(f.evaluationPenalty), laneAdjustment: rounded(f.laneAdjustment),
      skillAdjustment: rounded(f.skillAdjustment), finalScore: rounded(score),
    },
    riskLevel: m.riskLevel,
    verification: f.verification,
    reasons: [
      ...reasons,
      f.matchedStackTags.length > 0
        ? `score driven by stack match ${f.stackMatch.toFixed(2)} (${f.matchedStackTags.join(", ")})`
        : "score driven by baseline quality/security/freshness",
    ].slice(0, 6),
  };
};

export const orderSkillCandidates = (recommendations: Recommendation[]) =>
  orderScoredCandidates(recommendations.filter((r) => r.score > 0.25), (r) => r.score, (r) => r.skillId, (r) => r.scoreBreakdown.qualityScore);

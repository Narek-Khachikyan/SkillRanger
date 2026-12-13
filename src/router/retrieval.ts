import type { ProjectFingerprint } from "../types.ts";
import type { RoutingContext } from "./context.ts";
import { orderScoredCandidates, scoreFreshness, scoreSharedFeatures } from "../recommender/scoring.ts";
import type { RouterSelectableRisk, RouterSkillRole, TaskProfile } from "./types.ts";
import type { TaskAnalyzerSkillMetadata } from "./analyzer.ts";
import { actionCompatibilityScore, scoreActionCompatibility } from "./action-compatibility.ts";
import { calculateRequirementCoverage } from "./coverage.ts";
import { collectAvailableEvidence, evaluateRequiredEvidence, requiredEvidenceForCandidate } from "./evidence.ts";
import type { NominatedPrimaryEligibilityFacts } from "./nomination-resolution.ts";
import type { CanonicalRequirement } from "./requirements.ts";
import type { MatchedRoutingSignal } from "./vocabulary/match.ts";
import { canonical } from "./canonical.ts";

export type RouterSkillMetadata = TaskAnalyzerSkillMetadata & {
  id: string; displayName: string; version: string; riskLevel: RouterSelectableRisk | "high" | "block";
  packageChecksum?: string; source?: "installed" | "bundled-registry" | "test-fixture-registry";
  auditPassed?: boolean; supportedTargets?: string[]; targetAgents?: string[];
  strictContract?: "valid" | "missing" | "input-required"; installed?: boolean; score?: number;
  requiredCapabilities?: string[]; routingRequiredCapabilities?: string[];
  verificationRequiredCapabilities?: string[]; strictPrerequisiteCapabilities?: string[];
  optionalCapabilities?: string[]; complements?: string[]; dependencies?: string[];
  conflictsWith?: string[]; supersedes?: string[]; instructionBytes?: number;
  environmentSignals?: string[]; applicabilitySignal?: { collection: string; name: string; minConfidence: number };
  securityScore?: number; qualityScore?: number; freshnessDate?: string;
  evaluationPenalty?: number; compatibilityScore?: number; laneAdjustment?: number; skillAdjustment?: number;
  auditDigest?: string; lockfileMatch?: boolean; installedFileSetMatch?: boolean;
  contractInputAccepted?: boolean; contractMustRead?: string[];
};
export type RouterCandidate = {
  skill: RouterSkillMetadata; score: number; eligibleRoles: RouterSkillRole[];
  reasons: string[]; missingCapabilities: string[]; missingOptionalCapabilities: string[];
  verificationStatus: "ready" | "guidance-only" | "not-required";
};
export type RetrieveSkillCandidatesInput = {
  profile: TaskProfile; requirements?: CanonicalRequirement[]; skills: RouterSkillMetadata[];
  targetAgent?: string; capabilities?: Iterable<string>; strict?: boolean;
  installedSkillIds?: Iterable<string>; selectedDomainIds?: Iterable<string>;
  primaryDomainId?: string; primaryThreshold?: number; fingerprint?: ProjectFingerprint;
  skillInputs?: Record<string, Record<string, unknown>>; deferRequiredCapabilities?: boolean;
  routingContext?: RoutingContext; matchedSignals?: MatchedRoutingSignal[];
  routingDate?: string; routingIntentTags?: string[]; maxSelectedRisk?: RouterSelectableRisk;
  nominatedSkillIds?: Iterable<string>; nominatedPrimarySkillIds?: Iterable<string>;
  nominatedRoles?: ReadonlyMap<string, "primary" | "companion" | "verification">;
};
export type CandidateRejection = { skillId: string; reason: string };
export type RetrieveSkillCandidatesResult = { candidates: RouterCandidate[]; primaryCandidates: RouterCandidate[]; rejections: CandidateRejection[] };

const AGENTS_MD_PATTERN = /agents\.md|agent instructions|agent context|coding agent guidance|инструкции для агента|контекст агента/i;
const ROLE_ORDER: RouterSkillRole[] = ["primary", "environment", "companion", "verification", "agent-context"];
const unique = (values: Iterable<string>) => new Set([...values].map(canonical));
const intersectionSize = (left: Iterable<string>, right: Iterable<string>) => {
  const rightSet = unique(right);
  return [...unique(left)].filter((v) => rightSet.has(v)).length;
};

export const buildNominatedPrimaryEligibilityFacts = (input: { retrieval: RetrieveSkillCandidatesResult; skillIds: Iterable<string> }): NominatedPrimaryEligibilityFacts[] => {
  const primaryEligibleIds = new Set(input.retrieval.primaryCandidates.map(({ skill }) => canonical(skill.id)));
  const seen = new Set<string>(), facts: NominatedPrimaryEligibilityFacts[] = [];
  for (const rawId of input.skillIds) {
    const skillId = canonical(rawId);
    if (seen.has(skillId)) continue;
    seen.add(skillId);
    const primaryRoleEligible = primaryEligibleIds.has(skillId);
    const baseRejectionReason = primaryRoleEligible ? undefined
      : input.retrieval.rejections.find(({ skillId: rId }) => canonical(rId) === skillId)?.reason
        ?? (input.retrieval.candidates.some(({ skill }) => canonical(skill.id) === skillId) ? "primary-role-ineligible" : "candidate-not-found");
    facts.push({ skillId, primaryRoleEligible, ...(baseRejectionReason === undefined ? {} : { baseRejectionReason }) });
  }
  return facts;
};

export const sortedPrimary = <T extends RouterCandidate>(
  items: T[], requirements: CanonicalRequirement[] = [], routingContext?: RoutingContext, nominationOrder?: ReadonlyMap<string, number>,
) => [...items].sort((a, b) =>
  (nominationOrder?.get(canonical(a.skill.id)) ?? Infinity) - (nominationOrder?.get(canonical(b.skill.id)) ?? Infinity) ||
  b.score - a.score || (b.skill.skillAdjustment ?? 0) - (a.skill.skillAdjustment ?? 0) ||
  calculateRequirementCoverage({ requirements, skill: b.skill, routingContext }).coveredWeight - calculateRequirementCoverage({ requirements, skill: a.skill, routingContext }).coveredWeight ||
  (b.skill.qualityScore ?? 0) - (a.skill.qualityScore ?? 0) || a.skill.id.localeCompare(b.skill.id));

const environmentSignalMatches = (fp: ProjectFingerprint | undefined, signal: string) => {
  const sep = signal.indexOf(":");
  if (!fp || sep < 1) return false;
  const op = signal.slice(0, sep), operand = signal.slice(sep + 1).toLowerCase();
  const values = op === "dependency" ? (fp.dependencies ?? []) : op === "framework" ? fp.frameworks.map((x) => x.name)
    : op === "language" ? fp.languages.map((x) => x.name) : op === "testing" ? fp.testing.map((x) => x.name)
    : op === "infrastructure" ? fp.infrastructure.map((x) => x.name) : fp.signals;
  return op === "file"
    ? values.some((v) => new RegExp(`^${operand.replace(/[.+^${}()|[\\]\\]/g, "\\\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "i").test(v))
    : values.some((v) => v.toLowerCase() === operand);
};

const applicabilitySignalMatches = (fp: ProjectFingerprint | undefined, signal: RouterSkillMetadata["applicabilitySignal"]) => {
  if (!fp || !signal) return false;
  const cols: Record<string, Array<{ name?: string; type?: string; confidence: number }>> = {
    projectTypes: fp.projectTypes, languages: fp.languages, frameworks: fp.frameworks, styling: fp.styling, testing: fp.testing, infrastructure: fp.infrastructure,
  };
  return (cols[signal.collection] ?? []).some((v) => (v.name ?? v.type ?? "").toLowerCase() === signal.name.toLowerCase() && v.confidence >= signal.minConfidence);
};

const hasExplicitTechIntent = (profile: TaskProfile, tech: string) =>
  profile.technologies.some((v) => canonical(v) === canonical(tech)) ||
  new RegExp(`\\b${tech.replace(/[.*+?^${}()|[\\]\\]/g, "\\\\$&")}\\b`, "i").test(profile.normalizedGoal);

const scoreSkill = (
  profile: TaskProfile, skill: RouterSkillMetadata, selectedDomains: Set<string>,
  fingerprint?: ProjectFingerprint, routingDate = "1970-01-01", routingIntentTags: string[] = [],
) => {
  const domainMatch = skill.domains.some((d) => selectedDomains.has(canonical(d))) ? 1 : 0;
  const actionMatches = profile.actions.filter((req) => skill.actions.some((sup) => actionCompatibilityScore(req, sup) > 0));
  const artifactMatch = intersectionSize(profile.artifactTypes, skill.artifactTypes);
  const techMatch = intersectionSize(profile.technologies, skill.technologyTags);
  const intentSignals = unique([...profile.evidence.filter(({ source }) => source === "prompt").map(({ id }) => id), ...profile.qualityGoals, ...routingIntentTags]);
  const intentMatch = intersectionSize(intentSignals, [...skill.intentTags, ...skill.qualityGoals]);
  const techScore = profile.technologies.length ? Math.min(1, techMatch / profile.technologies.length) : 0;
  const requestedScores = [
    ...(profile.actions.length ? [scoreActionCompatibility({ requestedActions: profile.actions, skillActions: skill.actions })] : []),
    ...(profile.artifactTypes.length ? [Math.min(1, artifactMatch / profile.artifactTypes.length)] : []),
    ...(profile.technologies.length ? [techScore] : []),
    ...(intentSignals.size ? [Math.min(1, intentMatch / intentSignals.size)] : []),
  ];
  const envSignals = skill.environmentSignals ?? [];
  const environmentMatch = envSignals.length ? envSignals.filter((s) => environmentSignalMatches(fingerprint, s)).length / envSignals.length : 0;

  const score = skill.score ?? scoreSharedFeatures({
    stackMatch: Math.max(domainMatch, techScore, environmentMatch),
    userIntentMatch: requestedScores.length ? requestedScores.reduce((s, v) => s + v, 0) / requestedScores.length : 0,
    effectiveQualityScore: skill.qualityScore ?? 0.5, securityScore: skill.securityScore ?? 0.5,
    freshnessScore: scoreFreshness(skill.freshnessDate, routingDate), compatibilityScore: skill.compatibilityScore ?? 1,
    duplicatePenalty: 0, evaluationPenalty: skill.evaluationPenalty ?? 0, laneAdjustment: skill.laneAdjustment ?? 0, skillAdjustment: skill.skillAdjustment ?? 0,
  });
  const skillArtifacts = unique(skill.artifactTypes), skillTech = unique(skill.technologyTags), skillIntents = unique([...skill.intentTags, ...skill.qualityGoals]);
  const reasons = [
    ...(domainMatch ? skill.domains.filter((id) => selectedDomains.has(canonical(id))).map((id) => `domain-match:${id}`) : []),
    ...[...unique(actionMatches)].map((id) => `action-match:${id}`),
    ...(artifactMatch ? [...unique(profile.artifactTypes)].filter((id) => skillArtifacts.has(id)).map((id) => `artifact-match:${id}`) : []),
    ...(techMatch ? [...unique(profile.technologies)].filter((id) => skillTech.has(id)).map((id) => `technology-match:${id}`) : []),
    ...(environmentMatch > 0 ? [`environment-match:${skill.id}`] : []),
    ...(intentMatch ? [...unique(profile.qualityGoals)].filter((id) => skillIntents.has(id)).map((id) => `quality-goal-match:${id}`) : []),
  ];
  return { score, reasons: reasons.length ? reasons : [`domain-match:${skill.domains[0] ?? "unknown"}`] };
};

export const retrieveSkillCandidates = (input: RetrieveSkillCandidatesInput): RetrieveSkillCandidatesResult => {
  const targetAgent = input.targetAgent ?? "codex", capabilities = unique(input.capabilities ?? []), installed = unique(input.installedSkillIds ?? []);
  const selectedDomains = unique(input.selectedDomainIds ?? input.profile.domains.filter(({ available }) => available).map(({ id }) => id));
  const primaryDomainId = input.primaryDomainId ? canonical(input.primaryDomainId) : undefined;
  const threshold = input.primaryThreshold ?? 0.60, maxRisk = input.maxSelectedRisk ?? "medium";
  const nominatedPrimaryIds = unique(input.nominatedPrimarySkillIds ?? input.nominatedSkillIds ?? []);
  const availableEvidence = collectAvailableEvidence({ matchedSignals: input.matchedSignals ?? [] });
  const hasAgentsMdSignal = Boolean(
    input.routingIntentTags?.includes("agents-md-bootstrap") ||
    input.matchedSignals?.some((s) => AGENTS_MD_PATTERN.test(s.phrase) || s.id.includes("agents-md")) ||
    (input.profile.normalizedGoal && AGENTS_MD_PATTERN.test(input.profile.normalizedGoal)),
  );

  const rejections: CandidateRejection[] = [];
  const reject = (skillId: string, reason: string) => { rejections.push({ skillId, reason }); return [] as RouterCandidate[]; };

  const candidates = input.skills.flatMap((skill) => {
    let eligibleRoles = ROLE_ORDER.filter((r) => skill.roles?.includes(r));
    if (!eligibleRoles.length) return reject(skill.id, "router-metadata-incomplete");
    const nominatedPrimary = nominatedPrimaryIds.has(canonical(skill.id));
    if (!skill.domains.some((d) => selectedDomains.has(canonical(d))) && !nominatedPrimary) return reject(skill.id, "domain-mismatch");
    if (primaryDomainId && eligibleRoles.includes("primary") && !nominatedPrimary && !skill.domains.some((d) => canonical(d) === primaryDomainId)) {
      eligibleRoles = eligibleRoles.filter((r) => r !== "primary");
      if (!eligibleRoles.length) return reject(skill.id, "primary-domain-mismatch");
    }
    if (skill.id === "frontend.agents-md-bootstrap" && !hasAgentsMdSignal) return reject(skill.id, "agents-md-intent-required");
    if (!input.strict && skill.applicabilitySignal && !applicabilitySignalMatches(input.fingerprint, skill.applicabilitySignal) && ![skill.applicabilitySignal.name, ...skill.technologyTags].some((t) => hasExplicitTechIntent(input.profile, t))) {
      eligibleRoles = eligibleRoles.filter((r) => r !== "primary" && r !== "companion");
      if (!eligibleRoles.length) return reject(skill.id, "environment-signal-unmet");
    }
    if (input.routingContext && (eligibleRoles.includes("primary") || eligibleRoles.includes("companion"))) {
      const ev = evaluateRequiredEvidence({ required: requiredEvidenceForCandidate({ routingContext: input.routingContext, candidateId: skill.id, candidateDomainIds: skill.domains }), available: availableEvidence });
      if (!ev.allowed) { ev.reasons.forEach((reason) => rejections.push({ skillId: skill.id, reason })); return []; }
    }
    if (skill.riskLevel === "high" || skill.riskLevel === "block" || (maxRisk === "low" && skill.riskLevel === "medium")) return reject(skill.id, "risk-blocked");
    if (skill.auditPassed === false) return reject(skill.id, "audit-failed");
    const targets = skill.supportedTargets ?? skill.targetAgents;
    if (targets?.length && !targets.some((t) => canonical(t) === canonical(targetAgent))) return reject(skill.id, "target-incompatible");
    if (input.strict && (!installed.has(skill.id) || skill.installed === false)) return reject(skill.id, "strict-installed-only");
    if (input.strict && (skill.strictContract !== "valid" || skill.lockfileMatch === false || skill.installedFileSetMatch === false || skill.contractInputAccepted === false)) return reject(skill.id, "strict-contract-v2");

    const missingCap = (caps?: string[]) => (caps ?? []).filter((c) => !capabilities.has(canonical(c)));
    const missing = missingCap(skill.requiredCapabilities), missingRouting = missingCap(skill.routingRequiredCapabilities ?? skill.requiredCapabilities);
    const missingVerification = missingCap(skill.verificationRequiredCapabilities), missingOptional = missingCap(skill.optionalCapabilities);
    if (missingRouting.length && eligibleRoles.some((r) => r !== "verification") && !input.deferRequiredCapabilities) return reject(skill.id, "required-capability-missing");

    const scored = scoreSkill(input.profile, skill, selectedDomains, input.fingerprint, input.routingDate, input.routingIntentTags);
    const nominatedRole = input.nominatedRoles?.get(canonical(skill.id));
    if (nominatedRole !== undefined) {
      eligibleRoles = eligibleRoles.filter((r) => r === nominatedRole);
      if (!eligibleRoles.length) return reject(skill.id, "nominated-role-ineligible");
    }
    if (eligibleRoles.includes("primary") && scored.score < threshold && !nominatedPrimary) {
      eligibleRoles = eligibleRoles.filter((r) => r !== "primary");
      if (!eligibleRoles.length) return reject(skill.id, "primary-score-below-threshold");
    }
    const verificationStatus: RouterCandidate["verificationStatus"] = missingVerification.length ? "guidance-only"
      : eligibleRoles.includes("verification") || (skill.verificationRequiredCapabilities?.length ?? 0) > 0 ? "ready" : "not-required";
    return [{ skill, score: Number(scored.score.toFixed(3)), eligibleRoles, reasons: scored.reasons, missingCapabilities: missing, missingOptionalCapabilities: missingOptional, verificationStatus }];
  });

  const ordered = orderScoredCandidates(candidates, (c) => c.score, (c) => c.skill.id, (c) => c.skill.qualityScore ?? 0);
  return {
    candidates: ordered,
    primaryCandidates: sortedPrimary(ordered.filter(({ eligibleRoles }) => eligibleRoles.includes("primary")), input.requirements, input.routingContext),
    rejections,
  };
};

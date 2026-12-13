import type { ProjectFingerprint } from "../types.ts";
import type { RoutingContext } from "./context.ts";
import type { DomainCandidate, SemanticHint, TaskProfile, TaskSignalEvidence } from "./types.ts";
import type { MatchedRoutingSignal } from "./vocabulary/match.ts";
import { taskSegmentId, type InternalTaskSegment } from "./segmentation.ts";
import { canonical } from "./canonical.ts";
import type { TaskAnalyzerDomainMetadata, TaskAnalyzerSkillMetadata } from "./analyzer.ts";

export const defaultRouterThresholds = {
  primaryDomain: 0.45, supportingDomain: 0.40, ambiguityDelta: 0.05,
  primarySkill: 0.60, companionSkill: 0.54, verificationSkill: 0.52, environmentSkill: 0.50,
} as const;

export type RouterDomainResolverInput = {
  profile: TaskProfile; domains: TaskAnalyzerDomainMetadata[]; skills: TaskAnalyzerSkillMetadata[];
  fingerprint?: ProjectFingerprint; availableDomainIds?: Iterable<string>; eligiblePrimaryDomainIds?: Iterable<string>;
  thresholds?: Partial<typeof defaultRouterThresholds>; routingIntentTags?: string[];
  routingContext?: RoutingContext; routingSignals?: MatchedRoutingSignal[];
};
export type DomainScore = {
  id: string; projectMatch: number; taskIntentMatch: number; artifactMatch: number; technologyMatch: number;
  semanticScore: number; domainEligible: boolean; available: boolean; hasEligiblePrimary: boolean;
  reasons: string[]; evidence: TaskSignalEvidence[];
};
export type DomainResolution = {
  candidates: DomainCandidate[]; scores: DomainScore[]; primaryDomainId?: string;
  supportingDomainIds: string[]; ambiguousDomainIds: string[]; clarificationRequired: boolean; warnings: string[];
};
export type DomainSemanticScoreInput = {
  projectMatch: number; directTaskIntentMatch: number; hostTaskIntentMatch: number;
  directArtifactMatch: number; hostArtifactMatch: number; directTechnologyMatch: number; hostTechnologyMatch: number;
  directProfileDomainConfidence: number; hostProfileDomainConfidence: number;
  matchingHostSignalKinds: SemanticHint["kind"][]; hasDirectDomainEvidence: boolean;
  hasFingerprintEvidence: boolean; hostSignalsAgree: boolean; hasDirectConflict: boolean;
};

const DOMAIN_SIGNAL_KINDS = new Set(["domain", "artifact", "intent", "technology", "quality"]);
const REQUIREMENT_KINDS = ["action", "artifact", "intent", "technology", "quality"];
const unit = (v: number) => Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0;
const unique = (values: Iterable<string>) => [...new Set([...values].map(canonical))];

export const combineDomainSemanticScore = (raw: DomainSemanticScoreInput) => {
  const i = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === "number" ? unit(v) : v])) as unknown as DomainSemanticScoreInput;
  const hostOk = i.hostSignalsAgree && !i.hasDirectConflict;
  const weighted = 0.45 * i.projectMatch + 0.30 * Math.max(i.directTaskIntentMatch, hostOk ? i.hostTaskIntentMatch : 0) +
    0.15 * Math.max(i.directArtifactMatch, hostOk ? i.hostArtifactMatch : 0) + 0.10 * Math.max(i.directTechnologyMatch, hostOk ? i.hostTechnologyMatch : 0);
  let score = Math.max(weighted, i.directProfileDomainConfidence, hostOk ? i.hostProfileDomainConfidence : 0);
  if (!i.hasDirectDomainEvidence && !i.hasFingerprintEvidence && new Set(i.matchingHostSignalKinds).size < 2) score = Math.min(score, 0.44);
  return score;
};

const weightedMatch = (signals: string[], vocab: Array<{ value: string; weight: number }>) => {
  const set = new Set(signals.map(canonical));
  return vocab.reduce((best, e) => set.has(canonical(e.value)) ? Math.max(best, e.weight) : best, 0);
};
const unitVocab = (values: string[]) => values.map((value) => ({ value, weight: 1 }));

const resolveHostAgreement = (signals?: MatchedRoutingSignal[]) => {
  const hostOwnerSets = (signals ?? []).filter(({ source }) => source === "host-semantic").map(({ ownerIds }) => ownerIds.filter((id) => id !== "core"));
  const agreedHostDomain = hostOwnerSets.length && hostOwnerSets.every((o) => o.length === 1 && o[0] === hostOwnerSets[0][0]) ? hostOwnerSets[0][0] : undefined;
  const directConflict = Boolean(agreedHostDomain && signals?.some((s) =>
    s.source !== "host-semantic" && s.confidence >= 0.6 && DOMAIN_SIGNAL_KINDS.has(s.kind) &&
    (() => { const o = s.ownerIds.filter((id) => id !== "core"); return o.length > 0 && !o.includes(agreedHostDomain); })()));
  return { agreedHostDomain, directConflict };
};

const domainEvidence = (domain: TaskAnalyzerDomainMetadata, profile: TaskProfile, fp?: ProjectFingerprint) => {
  const aliases = new Set([domain.id, ...domain.routing.aliases, ...domain.routing.intentTags].map(canonical));
  const projectTags = new Set(domain.routing.projectTags.map(canonical));
  const artifactTags = new Set(domain.routing.artifactTypes.map(canonical));
  const techTags = new Set(domain.routing.technologyTags.map(canonical));
  const fromProfile = profile.evidence.filter((e) =>
    (e.kind === "domain" && (aliases.has(canonical(e.id)) || (e.source === "fingerprint" && projectTags.has(canonical(e.id))))) ||
    (e.kind === "artifact" && artifactTags.has(canonical(e.id))) || (e.kind === "technology" && techTags.has(canonical(e.id))));
  const fromFp = fp ? [...fp.languages, ...fp.frameworks, ...fp.testing, ...fp.infrastructure]
    .filter(({ name }) => techTags.has(canonical(name))).map(({ name }) => ({ source: "fingerprint" as const, kind: "technology" as const, id: name })) : [];
  const seen = new Set<string>();
  return [...fromProfile, ...fromFp].filter((e) => { const k = `${e.source}:${e.kind}:${e.id}`; return seen.has(k) ? false : (seen.add(k), true); });
};

const scoreDomain = (
  domain: TaskAnalyzerDomainMetadata, input: RouterDomainResolverInput,
  available: Set<string>, eligiblePrimary: Set<string>, hostAgreement: { agreedHostDomain?: string; directConflict: boolean },
): DomainScore => {
  const { profile, fingerprint: fp } = input;
  const domainKey = canonical(domain.id);
  const projectSignals = fp ? [...fp.projectTypes.map((p) => p.type), ...fp.languages.map((p) => p.name), ...fp.frameworks.map((p) => p.name), ...fp.testing.map((p) => p.name), ...fp.infrastructure.map((p) => p.name), ...fp.tags] : [];
  const projectMatch = projectSignals.length ? weightedMatch(projectSignals, unitVocab(domain.routing.projectTags)) : 0;

  const directSignals = input.routingSignals?.filter(({ source }) => source !== "host-semantic");
  const sigIds = (kind: MatchedRoutingSignal["kind"]) => directSignals?.filter((s) => s.kind === kind).map(({ id }) => id);
  const directQuality = sigIds("quality") ?? profile.qualityGoals, directArtifacts = sigIds("artifact") ?? profile.artifactTypes;
  const directTech = sigIds("technology") ?? profile.technologies, directIntents = sigIds("intent") ?? input.routingIntentTags ?? [];
  const taskSignals = [...(sigIds("action") ?? profile.actions), ...directQuality, ...profile.constraints, ...profile.acceptanceCriteria, ...directArtifacts, ...directTech, ...directIntents, ...profile.evidence.filter(({ source }) => source === "prompt").map(({ id }) => id)];

  const domainSkills = input.skills.filter(({ domains }) => domains.some((id) => canonical(id) === domainKey));
  const skillSignals = domainSkills.flatMap(({ intentTags, artifactTypes, technologyTags, qualityGoals }) => [...intentTags, ...artifactTypes, ...technologyTags, ...qualityGoals]);
  const directTaskIntentMatch = Math.max(
    profile.domains.some(({ id, evidence }) => canonical(id) === domainKey && evidence.some(({ source }) => source === "prompt")) ? 1 : 0,
    weightedMatch(taskSignals, [{ value: domain.id, weight: 1 }, ...unitVocab(domain.routing.intentTags), ...domain.routing.aliases.map((value) => ({ value, weight: 0.7 }))]),
    weightedMatch(directIntents, unitVocab(domain.routing.intentTags)),
    weightedMatch(directQuality, unitVocab(domainSkills.flatMap(({ qualityGoals }) => qualityGoals))),
  );
  const directArtifactMatch = weightedMatch(directArtifacts, unitVocab(domain.routing.artifactTypes));
  const directTechnologyMatch = weightedMatch(directTech, unitVocab(domain.routing.technologyTags));
  const profileDomain = profile.domains.find(({ id }) => canonical(id) === domainKey);
  const directProfileDomainConfidence = profileDomain?.evidence.some(({ source }) => source === "prompt") ? profileDomain.confidence : 0;
  const hasDirectDomainEvidence = directProfileDomainConfidence > 0 || (directSignals ?? []).some((s) =>
    DOMAIN_SIGNAL_KINDS.has(s.kind) && ((s.kind === "domain" && canonical(s.id) === domainKey) || s.ownerIds.some((id) => id !== "core" && canonical(id) === domainKey)));

  const hostSignals = (input.routingSignals ?? []).filter((s) => s.source === "host-semantic" && ((s.kind === "domain" && canonical(s.id) === domainKey) || s.ownerIds.some((id) => canonical(id) === domainKey)));
  const hostLane = (kinds: MatchedRoutingSignal["kind"][]) => Math.max(0, ...hostSignals.filter(({ kind }) => kinds.includes(kind)).map(({ confidence }) => confidence));
  const hostTaskIntentMatch = hostLane(["action", "intent", "quality"]), hostArtifactMatch = hostLane(["artifact"]), hostTechnologyMatch = hostLane(["technology"]);
  const hostOk = hostAgreement.agreedHostDomain === domain.id && !hostAgreement.directConflict;

  const semanticScore = combineDomainSemanticScore({
    projectMatch, directTaskIntentMatch, hostTaskIntentMatch, directArtifactMatch, hostArtifactMatch,
    directTechnologyMatch, hostTechnologyMatch, directProfileDomainConfidence, hostProfileDomainConfidence: hostLane(["domain"]),
    matchingHostSignalKinds: hostSignals.map(({ kind }) => kind).filter((k): k is SemanticHint["kind"] => k !== "constraint" && k !== "acceptance"),
    hasDirectDomainEvidence, hasFingerprintEvidence: projectMatch > 0,
    hostSignalsAgree: hostAgreement.agreedHostDomain === domain.id, hasDirectConflict: hostAgreement.directConflict,
  });

  const taskIntentMatch = Math.max(directTaskIntentMatch, hostOk ? hostTaskIntentMatch : 0);
  const domainEligible = taskIntentMatch > 0 || (hostOk && hostSignals.length > 0 && (new Set(hostSignals.map(({ kind }) => kind)).size >= 2 || hasDirectDomainEvidence || projectMatch > 0));
  const action = profile.actions.find((id) => domainSkills.some(({ actions }) => actions.includes(id)));
  const artifact = profile.artifactTypes.find((id) => domain.routing.artifactTypes.some((t) => canonical(t) === canonical(id)));
  const tech = profile.technologies.find((id) => domain.routing.technologyTags.some((t) => canonical(t) === canonical(id)));
  const quality = profile.qualityGoals.find((id) => skillSignals.some((t) => canonical(t) === canonical(id)));
  const reasons = [
    ...(taskIntentMatch > 0 ? [`domain-match:${domain.id}`] : []), ...(action ? [`action-match:${action}`] : []),
    ...(projectMatch > 0 ? [`environment-match:${domain.id}`] : []), ...(artifact ? [`artifact-match:${artifact}`] : []),
    ...(tech ? [`technology-match:${tech}`] : []), ...(quality ? [`quality-goal-match:${quality}`] : []),
  ];
  return {
    id: domain.id, projectMatch, taskIntentMatch,
    artifactMatch: Math.max(directArtifactMatch, hostOk ? hostArtifactMatch : 0),
    technologyMatch: Math.max(directTechnologyMatch, hostOk ? hostTechnologyMatch : 0),
    semanticScore, domainEligible, available: available.has(domain.id), hasEligiblePrimary: eligiblePrimary.has(domain.id),
    reasons, evidence: domainEvidence(domain, profile, fp),
  };
};

export const resolveDomains = (input: RouterDomainResolverInput): DomainResolution => {
  const thresholds = { ...defaultRouterThresholds, ...input.thresholds };
  const available = new Set(unique(input.availableDomainIds ?? input.domains.map(({ id }) => id)));
  const eligiblePrimary = new Set(unique(input.eligiblePrimaryDomainIds ?? input.skills.filter(({ roles }) => roles?.includes("primary")).flatMap(({ domains }) => domains)));
  const hostAgreement = resolveHostAgreement(input.routingSignals);
  const scores = input.domains.map((d) => scoreDomain(d, input, available, eligiblePrimary, hostAgreement))
    .sort((a, b) => b.semanticScore - a.semanticScore || a.id.localeCompare(b.id));
  const warnings = hostAgreement.directConflict && hostAgreement.agreedHostDomain ? [`host-semantic-conflict:${hostAgreement.agreedHostDomain}`] : [];
  const eligible = scores.filter(({ available: ok }) => ok);
  const [top, second] = eligible.filter(({ semanticScore, hasEligiblePrimary, domainEligible }) => hasEligiblePrimary && semanticScore + Number.EPSILON >= thresholds.primaryDomain && domainEligible);
  const topDom = input.domains.find(({ id }) => id === top?.id), secDom = input.domains.find(({ id }) => id === second?.id);
  const incompatibleSurfaces = Boolean(top && second && topDom?.targetSurface !== undefined && secDom?.targetSurface !== undefined && canonical(topDom.targetSurface) !== canonical(secDom.targetSurface));
  const ambiguousDomainIds = top && second && incompatibleSurfaces && top.semanticScore - second.semanticScore <= thresholds.ambiguityDelta && !(top.projectMatch > 0 || second.projectMatch > 0) ? [top.id, second.id] : [];
  const primaryDomainId = ambiguousDomainIds.length ? undefined : top?.id;
  const supportingDomainIds = eligible.filter(({ id, semanticScore }) => id !== top?.id && semanticScore + Number.EPSILON >= thresholds.supportingDomain).map(({ id }) => id);
  const candidates: DomainCandidate[] = scores
    .filter(({ id, semanticScore, available: ok }) => ok && (semanticScore + Number.EPSILON >= thresholds.supportingDomain || ambiguousDomainIds.includes(id)))
    .map((s) => ({ id: s.id, confidence: Number(s.semanticScore.toFixed(3)), role: s.id === primaryDomainId ? "primary" : "supporting", available: s.available, reasons: s.reasons, evidence: s.evidence }));
  return { candidates, scores, primaryDomainId, supportingDomainIds, ambiguousDomainIds, clarificationRequired: ambiguousDomainIds.length > 0, warnings };
};

export const normalizeDomainAlias = (value: string, domains: TaskAnalyzerDomainMetadata[]) => {
  const norm = canonical(value);
  return domains.find((d) => [d.id, ...d.routing.aliases].some((a) => canonical(a) === norm))?.id;
};

export const resolveTaskSegments = (input: {
  segments: InternalTaskSegment[]; profile: TaskProfile; domains: TaskAnalyzerDomainMetadata[];
  skills: TaskAnalyzerSkillMetadata[]; fingerprint?: ProjectFingerprint; availableDomainIds: string[];
}) => {
  if (input.segments.length < 2) return [];
  const resolved = input.segments.map((seg): InternalTaskSegment => {
    const ids = (kind: InternalTaskSegment["requirements"][number]["kind"]) => seg.requirements.filter((r) => r.kind === kind).map(({ id }) => id);
    const directDomainIds = new Set([
      ...seg.explicitDomainIds,
      ...seg.matchedSignals.flatMap((s) => ["artifact", "intent", "technology", "quality"].includes(s.kind) ? (() => { const o = s.ownerIds.filter((id) => id !== "core"); return o.length === 1 ? o : []; })() : []),
    ]);
    const segmentProfile: TaskProfile = {
      ...input.profile, normalizedGoal: seg.requirements.map(({ kind, id }) => `${kind}:${id}`).join(" "),
      actions: ids("action") as TaskProfile["actions"], artifactTypes: ids("artifact"), technologies: ids("technology"), qualityGoals: ids("quality"),
      constraints: [], acceptanceCriteria: [], subtasks: [],
      domains: seg.candidateDomainIds.map((id, i) => ({
        id, confidence: directDomainIds.has(id) ? 0.7 : 0.45, role: i === 0 ? "primary" : "supporting",
        available: input.availableDomainIds.includes(id), reasons: [`domain-match:${id}`],
        evidence: directDomainIds.has(id) ? [{ source: "prompt", kind: "domain", id }] : [],
      })),
      evidence: seg.matchedSignals.flatMap((s) => s.kind === "intent" ? [] : [{ source: "prompt" as const, kind: s.kind, id: s.id }]),
    };
    const res = resolveDomains({
      profile: segmentProfile, domains: input.domains, skills: input.skills, fingerprint: input.fingerprint,
      availableDomainIds: input.availableDomainIds, eligiblePrimaryDomainIds: input.availableDomainIds,
      routingIntentTags: ids("intent"), routingSignals: seg.matchedSignals,
    });
    const candidateDomainIds = res.primaryDomainId ? [res.primaryDomainId, ...res.candidates.map(({ id }) => id).filter((id) => id !== res.primaryDomainId)] : res.ambiguousDomainIds;
    const value = { ...seg, primaryDomainId: res.primaryDomainId, candidateDomainIds };
    return { ...value, id: taskSegmentId(value) };
  });
  if (resolved.some(({ primaryDomainId }) => primaryDomainId === undefined)) return [];
  const grouped = new Map<string, InternalTaskSegment[]>();
  for (const seg of resolved) grouped.set(seg.primaryDomainId!, [...(grouped.get(seg.primaryDomainId!) ?? []), seg]);
  if (grouped.size < 2) return [];
  return [...grouped].map(([primaryDomainId, segments]) => {
    const requirements = [...new Map(segments.flatMap(({ requirements }) => requirements).map((r) => [`${r.kind}:${r.id}`, r])).values()]
      .sort((a, b) => REQUIREMENT_KINDS.indexOf(a.kind) - REQUIREMENT_KINDS.indexOf(b.kind) || a.id.localeCompare(b.id));
    const candidateDomainIds = [primaryDomainId, ...unique(segments.flatMap(({ candidateDomainIds }) => candidateDomainIds).filter((id) => id !== primaryDomainId))];
    return {
      id: taskSegmentId({ ...segments[0], requirements, candidateDomainIds, primaryDomainId }),
      normalizedGoal: requirements.map(({ kind, id }) => `${kind}:${id}`).join(" "),
      actions: requirements.filter(({ kind }) => kind === "action").map(({ id }) => id) as TaskProfile["actions"],
      artifactTypes: requirements.filter(({ kind }) => kind === "artifact").map(({ id }) => id),
      candidateDomainIds,
    };
  });
};

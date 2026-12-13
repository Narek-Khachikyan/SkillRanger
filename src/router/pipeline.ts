import type { ProjectFingerprint } from "../types.ts";
import { analyzeTask, type TaskAnalyzerDomainMetadata } from "./analyzer.ts";
import { canonical, skillIndexById } from "./canonical.ts";
import type { SkillCatalogSnapshot } from "./catalog.ts";
import { composeSkillSet, type CandidateRejection, type RouterLimits, type RouterSkillMetadata } from "./composer.ts";
import type { RoutingContext } from "./context.ts";
import type { ContinuationAnswer, RouterClarificationQuestion } from "./continuation.ts";
import { primarySkillAmbiguityQuestionId, resolveDeclaredPrimarySkillClarification, resolveNomination, type ResolvedNomination } from "./nomination-resolution.ts";
import { createRetrievalBoundary } from "./retrieval-boundary.ts";
import type { RetrieveSkillCandidatesInput } from "./retrieval.ts";
import { defaultRouterThresholds, normalizeDomainAlias, resolveDomains } from "./resolver.ts";
import {
  detectExplicitSkillChoice, RoutingProposalError, validateRoutingProposal,
  type RoutingProposalInput, type RoutingProposalProjection, type RoutingProposalRefresh, type ValidatedRoutingProposal,
} from "./routing-proposal.ts";
import { validateSemanticHints } from "./semantic-hints.ts";
import type { MatchedRoutingSignal } from "./vocabulary/match.ts";
import {
  limitedDeterministicFallbackMode, modelAssistedMode, semanticRecallLimitedWarning,
  type DomainCandidate, type PreparedSelections, type RouterClarification, type RoutingMode,
  type SemanticHintsInput, type TaskProfile, type TaskSubtask, type TriggerParseResult,
} from "./types.ts";

export const routerAlgorithmVersion = "router/2.1" as const;

export type RoutingPipelineInput = {
  trigger: Extract<TriggerParseResult, { activated: true }>; activation: { mode: "explicit" | "direct" };
  skills: RouterSkillMetadata[]; domains: TaskAnalyzerDomainMetadata[]; fingerprint: ProjectFingerprint;
  routingContext: RoutingContext; targetAgent: string; strict: boolean; capabilities: string[];
  routingDate: string; limits: RouterLimits; catalog?: SkillCatalogSnapshot;
  routingProposal?: RoutingProposalInput; semanticHints?: SemanticHintsInput; answers?: ContinuationAnswer[];
};

export type RoutingPipelineOutcome =
  | RoutingProposalRefresh
  | { status: "prepared"; selections: PreparedSelections; selectedSkillIds: string[]; primaryDomain: string }
  | { status: "clarification_required"; clarification: RouterClarification }
  | { status: "decomposition_required"; decomposition: { subtasks: TaskSubtask[] } }
  | { status: "no_matching_skills"; suggestedAction: string; reasonCode?: string }
  | { status: "strict-requirements-unmet"; missing: Array<{ skillId: string; requirement: "installed-skill" | "lockfile-match" | "strict-contract-v2" | "skill-input" | "capability" }> }
  | { status: "context_budget_exceeded"; requiredBytes: number; allowedBytes: number; blockingSkillIds: string[] };

export type RoutingPipelineDecision = {
  schemaVersion: "routing-decision/1.0"; mode: RoutingMode; outcome: RoutingPipelineOutcome; warnings: string[];
  signals: { matchedSignals: MatchedRoutingSignal[]; routingIntentTags: string[] };
  taskProfile?: TaskProfile; domains: DomainCandidate[];
  digests: { registryDigest: string; signalDigest: string; vocabularyDigest: string; semanticHintsDigest: string };
  routingProposal?: RoutingProposalProjection;
  continuation: { ambiguousDomainIds: string[]; nominationOrder: string[]; skillAmbiguityIds: string[] };
  rejections: CandidateRejection[];
};

export type RoutingPipelineErrorCode = "routing-proposal-invalid" | "semantic-hint-invalid" | "clarification-answer-invalid" | "continuation-invalid";

export class RoutingPipelineError extends Error {
  readonly code: RoutingPipelineErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: RoutingPipelineErrorCode, message: string, details?: Record<string, unknown>) {
    super(message); this.name = "RoutingPipelineError"; this.code = code; this.details = details;
  }
}

const noMatchSuggestedAction = "Proceed without a SkillRanger workflow or add an audited domain pack.";
const questionFor = (domains: DomainCandidate[]): RouterClarificationQuestion[] => [{
  id: "primary-domain", text: "Which target surface should be the primary workflow?",
  options: domains.map(({ id }) => ({ value: canonical(id), label: id })),
}];
const applyClarification = (domainId: string, domains: DomainCandidate[]) =>
  domains.map((d) => ({ ...d, role: d.id === domainId ? "primary" as const : "supporting" as const }));

export const runRoutingPipeline = (input: RoutingPipelineInput): RoutingPipelineDecision => {
  if (input.routingProposal !== undefined && input.semanticHints !== undefined) throw new RoutingPipelineError("routing-proposal-invalid", "routingProposal and semanticHints cannot be submitted together.");
  if (input.routingProposal !== undefined && input.catalog === undefined) throw new RoutingPipelineError("routing-proposal-invalid", "routingProposal requires a preloaded skill catalog snapshot.");

  let routingProposal: ValidatedRoutingProposal | undefined;
  if (input.routingProposal !== undefined) {
    try {
      const checked = validateRoutingProposal({ proposal: input.routingProposal, prompt: input.trigger.normalizedIntent, catalog: input.catalog!, routingContext: input.routingContext });
      if ("status" in checked) {
        return {
          schemaVersion: "routing-decision/1.0", mode: limitedDeterministicFallbackMode, outcome: checked, warnings: [], domains: [],
          digests: { registryDigest: "", signalDigest: "", vocabularyDigest: "", semanticHintsDigest: "" },
          signals: { matchedSignals: [], routingIntentTags: [] },
          continuation: { ambiguousDomainIds: [], nominationOrder: [], skillAmbiguityIds: [] }, rejections: [],
        };
      }
      routingProposal = checked;
    } catch (e) {
      if (e instanceof RoutingProposalError) throw new RoutingPipelineError(e.code, e.message, e.details);
      throw e;
    }
  }

  const semanticHints = validateSemanticHints({ semanticHints: input.semanticHints, prompt: input.trigger.normalizedIntent, context: input.routingContext });
  if (semanticHints.issues.length) throw new RoutingPipelineError("semantic-hint-invalid", "Semantic routing hints are invalid.");

  const analysis = analyzeTask({
    prompt: input.trigger.normalizedIntent, domains: input.domains, skills: input.skills,
    routingContext: input.routingContext, semanticSignals: [...semanticHints.signals, ...(routingProposal?.semanticSignals ?? [])],
  });
  const digests = { registryDigest: input.routingContext.routingRegistryDigest, signalDigest: analysis.signalDigest, vocabularyDigest: input.routingContext.vocabularyDigest, semanticHintsDigest: semanticHints.digest };
  const mode: RoutingMode = routingProposal ? modelAssistedMode : limitedDeterministicFallbackMode;
  const signals = { matchedSignals: analysis.matchedSignals, routingIntentTags: analysis.routingIntentTags };
  let routingWarnings = [
    ...analysis.warnings,
    ...(routingProposal?.rejections.map(({ skillId, reasonCode }) => `routing-proposal-rejected:${skillId ?? "unknown"}:${reasonCode}`) ?? []),
    ...(mode === limitedDeterministicFallbackMode ? [semanticRecallLimitedWarning] : []),
  ];
  const installedSkillIds = input.skills.filter(({ installed }) => installed).map(({ id }) => id);
  const catalogSkill = (id: string) => input.catalog?.skills.find((s) => s.skillId === id);
  const explicitSkillId = routingProposal ? detectExplicitSkillChoice(input.trigger.normalizedIntent, input.skills.map(({ id }) => id)) : undefined;
  const declaredNominations = routingProposal?.nominations.map(({ skillId, role }) => ({ skillId, role })) ?? [];
  const nominationOrder = [...(explicitSkillId ? [explicitSkillId] : []), ...(routingProposal?.nominations.map(({ skillId }) => skillId) ?? [])];
  const declaredResolution = resolveNomination({ explicitSkillId, declaredNominations });
  const nominatedSkillIds = declaredResolution?.nominatedSkillIds ?? [];
  const primaryNominationOrder = declaredResolution?.primaryNominationOrder ?? [];
  const nominatedPrimarySkillIds = declaredResolution?.nominatedPrimarySkillIds ?? [];

  const resolution = resolveDomains({
    profile: analysis.profile, domains: input.domains, skills: input.skills, fingerprint: input.fingerprint,
    availableDomainIds: input.domains.map(({ id }) => id), thresholds: defaultRouterThresholds,
    routingIntentTags: analysis.routingIntentTags, routingContext: input.routingContext, routingSignals: analysis.matchedSignals,
  });

  const skillById = skillIndexById(input.skills);
  const routingCandidates = [...resolution.candidates];
  const routingCandidateIds = new Set(routingCandidates.map(({ id }) => canonical(id)));
  const visitedSkills = new Set<string>(), pendingSkills = [...primaryNominationOrder];
  while (pendingSkills.length) {
    const normId = canonical(pendingSkills.shift()!);
    if (visitedSkills.has(normId)) continue;
    visitedSkills.add(normId);
    const skill = skillById.get(normId);
    if (!skill) continue;
    for (const domainId of skill.domains) {
      const normDom = canonical(domainId);
      if (routingCandidateIds.has(normDom)) continue;
      routingCandidateIds.add(normDom);
      routingCandidates.push({ id: domainId, confidence: 0.75, role: "supporting", available: true, reasons: ["proposal-domain-binding"], evidence: [] });
    }
    pendingSkills.push(...(skill.dependencies ?? []));
  }

  const firstPrimaryNom = routingProposal?.nominations.find(({ role }) => role === "primary");
  const firstPrimaryDomain = firstPrimaryNom ? catalogSkill(firstPrimaryNom.skillId)?.domains[0] : undefined;
  const probeSelectedPrimary = routingProposal && firstPrimaryDomain ? firstPrimaryDomain : resolution.primaryDomainId;

  const retrievalInput = (primaryDomainId: string | undefined, strict: boolean, nom?: ResolvedNomination): RetrieveSkillCandidatesInput => ({
    profile: analysis.profile, requirements: analysis.requirements, skills: input.skills, targetAgent: input.targetAgent,
    capabilities: input.capabilities, strict, installedSkillIds, selectedDomainIds: routingCandidates.map(({ id }) => id),
    primaryDomainId, fingerprint: input.fingerprint, routingDate: input.routingDate, routingIntentTags: analysis.routingIntentTags,
    routingContext: input.routingContext, matchedSignals: analysis.matchedSignals, maxSelectedRisk: input.limits.maxSelectedRisk,
    ...(nom ? { nominatedSkillIds: nom.nominatedSkillIds, nominatedPrimarySkillIds: nom.nominatedPrimarySkillIds, nominatedRoles: nom.nominatedRoles } : {}),
  });

  const declaredAmbiguityIds = routingProposal?.ambiguity?.primarySkillIds ?? [];
  const probeBoundary = declaredAmbiguityIds.length && !explicitSkillId ? createRetrievalBoundary(retrievalInput(probeSelectedPrimary, false, declaredResolution)) : undefined;
  const ambiguityInput = {
    declaredAmbiguityIds, explicitSkillId, eligibilityFacts: probeBoundary?.eligibilityFacts(nominatedPrimarySkillIds) ?? [],
    declaredNominations, displayNameFor: (id: string) => catalogSkill(id)?.displayName,
  };
  const ambiguityClarification = resolveDeclaredPrimarySkillClarification(ambiguityInput);
  if (ambiguityClarification.kind === "ambiguity-ineligible") {
    throw new RoutingPipelineError("routing-proposal-invalid", `Declared primary ambiguity choices are not eligible primary nominations: ${ambiguityClarification.ineligibleSkillIds.join(", ")}.`);
  }
  const skillAmbiguityIds = ambiguityClarification.kind === "clarification-required" ? ambiguityClarification.eligibleSkillIds : [];
  routingWarnings = [...new Set([...routingWarnings, ...resolution.warnings])];
  if (input.answers !== undefined && !resolution.clarificationRequired && !skillAmbiguityIds.length) {
    throw new RoutingPipelineError("continuation-invalid", "Continuation input does not match a routing clarification.");
  }

  const questions = [
    ...(resolution.clarificationRequired ? questionFor(resolution.ambiguousDomainIds.map((id) => resolution.candidates.find((c) => c.id === id)!).filter(Boolean)) : []),
    ...(ambiguityClarification.kind === "clarification-required" ? [ambiguityClarification.question] : []),
  ];
  let selectedPrimary = resolution.primaryDomainId;
  let resolvedNomination = declaredResolution;
  if (questions.length && input.answers !== undefined) {
    if (resolution.clarificationRequired) {
      selectedPrimary = normalizeDomainAlias(input.answers.find(({ questionId }) => questionId === "primary-domain")?.value ?? "", input.domains);
      if (!selectedPrimary || !resolution.ambiguousDomainIds.includes(selectedPrimary)) throw new RoutingPipelineError("clarification-answer-invalid", "Clarification answer does not identify an available primary domain.");
    }
    if (skillAmbiguityIds.length) {
      const applied = resolveDeclaredPrimarySkillClarification({ ...ambiguityInput, answer: input.answers.find(({ questionId }) => questionId === primarySkillAmbiguityQuestionId)?.value });
      if (applied.kind !== "answer-accepted") throw new RoutingPipelineError("clarification-answer-invalid", "Clarification answer does not identify an available nominated skill.");
      resolvedNomination = applied.resolvedNomination;
    }
  }

  const proposalPrimarySkillId = resolvedNomination?.requiredPrimarySkillId ?? firstPrimaryNom?.skillId;
  const proposalPrimaryDomain = proposalPrimarySkillId ? catalogSkill(proposalPrimarySkillId)?.domains[0] : undefined;
  if (routingProposal && proposalPrimaryDomain) selectedPrimary = proposalPrimaryDomain;

  const continuation = { ambiguousDomainIds: resolution.ambiguousDomainIds, nominationOrder, skillAmbiguityIds };
  const makeDecision = (outcome: RoutingPipelineOutcome, domains = resolution.candidates, rejections: CandidateRejection[] = []): RoutingPipelineDecision => ({
    schemaVersion: "routing-decision/1.0", mode, outcome, warnings: routingWarnings, taskProfile: analysis.profile,
    domains, digests, signals, ...(routingProposal ? { routingProposal: routingProposal.projection } : {}), continuation, rejections,
  });

  if (questions.length && input.answers === undefined) return makeDecision({ status: "clarification_required", clarification: { questions } });
  if (!selectedPrimary) return makeDecision({ status: "no_matching_skills", suggestedAction: noMatchSuggestedAction });
  if (analysis.profile.subtasks.length >= 2) return makeDecision({ status: "decomposition_required", decomposition: { subtasks: analysis.profile.subtasks } });

  const reuseProbe = probeBoundary !== undefined && probeSelectedPrimary !== undefined && canonical(probeSelectedPrimary) === canonical(selectedPrimary);
  const composed = composeSkillSet({
    profile: analysis.profile, requirements: analysis.requirements, skills: input.skills, primaryDomainId: selectedPrimary,
    capabilities: input.capabilities, strict: input.strict, installedSkillIds, fingerprint: input.fingerprint,
    routingContext: input.routingContext, resolvedNomination, limits: input.limits,
    boundary: reuseProbe ? probeBoundary : createRetrievalBoundary(retrievalInput(selectedPrimary, input.strict, resolvedNomination)),
  });

  if (routingProposal) {
    const nominatedSet = new Set(nominatedSkillIds);
    routingWarnings = [...new Set([...routingWarnings, ...composed.rejections.filter(({ skillId }) => nominatedSet.has(skillId)).map(({ skillId, reason }) => `routing-proposal-rejected:${skillId}:${reason}`)])];
  }

  let composedPrimaryDomain = selectedPrimary;
  if (composed.status === "prepared") {
    const pDomains = composed.composed.primary.skill.domains;
    composedPrimaryDomain = pDomains.find((id) => canonical(id) === canonical(selectedPrimary)) ?? pDomains.find((id) => routingCandidateIds.has(canonical(id))) ?? pDomains[0] ?? selectedPrimary;
  }
  const outcome: RoutingPipelineOutcome = composed.status === "decomposition_required"
    ? { status: composed.status, decomposition: { subtasks: composed.subtasks } }
    : composed.status === "strict_requirements_unmet" ? { status: "strict-requirements-unmet", missing: composed.missing }
    : composed.status === "context_budget_exceeded" ? { status: composed.status, requiredBytes: composed.requiredBytes, allowedBytes: composed.allowedBytes, blockingSkillIds: composed.blockingSkillIds }
    : composed.status === "no_matching_skills" ? { status: composed.status, suggestedAction: noMatchSuggestedAction, ...(composed.reasonCode ? { reasonCode: composed.reasonCode } : {}) }
    : { status: "prepared", selections: composed.composed.selections, selectedSkillIds: composed.composed.all.map(({ skill }) => skill.id), primaryDomain: composedPrimaryDomain };
  return makeDecision(outcome, applyClarification(composedPrimaryDomain, routingCandidates), composed.rejections);
};

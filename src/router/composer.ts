import type { ProjectFingerprint } from "../types.ts";
import type { RoutingContext } from "./context.ts";
import { isCoreDomainSkill } from "./metadata.ts";
import { canonical } from "./canonical.ts";
import type { CanonicalRequirement } from "./requirements.ts";
import type { DomainCandidate, PreparedSelections, PreparedSkillSelection, RouterSelectableRisk, RouterSkillRole, TaskAction, TaskProfile, TaskSubtask } from "./types.ts";
import { actionRequirementCovered, calculateRequirementCoverage, dedupeRequirements, effectiveRequirementWeight, requirementKey } from "./coverage.ts";
import { explicitSkillChoiceReasonCode, resolvePrimaryArbitration, type ResolvedNomination } from "./nomination-resolution.ts";
import type { RetrievalBoundary } from "./retrieval-boundary.ts";
import { buildNominatedPrimaryEligibilityFacts, sortedPrimary, type CandidateRejection, type RetrieveSkillCandidatesResult, type RouterCandidate, type RouterSkillMetadata } from "./retrieval.ts";

export { buildNominatedPrimaryEligibilityFacts, retrieveSkillCandidates } from "./retrieval.ts";
export type { CandidateRejection, RetrieveSkillCandidatesInput, RetrieveSkillCandidatesResult, RouterCandidate, RouterSkillMetadata } from "./retrieval.ts";

export type RouterLimits = {
  maxSelectedRisk: RouterSelectableRisk; maxEnvironmentSkills: number; maxTaskCompanions: number;
  maxVerificationSkills: number; maxAgentContextSkills: number; maxCoreSkills: number;
  maxTotalSelectedSkills: number; maxInstructionBytes: number; maxAdditionalReadBytes: number;
  maxSingleFileBytes: number; chunkBytes: number;
};

export const defaultRouterLimits: RouterLimits = {
  maxSelectedRisk: "medium", maxEnvironmentSkills: 2, maxTaskCompanions: 2,
  maxVerificationSkills: 2, maxAgentContextSkills: 1, maxCoreSkills: 3,
  maxTotalSelectedSkills: 7, maxInstructionBytes: 120_000, maxAdditionalReadBytes: 80_000,
  maxSingleFileBytes: 256_000, chunkBytes: 16_384,
};

export type SelectedRouterCandidate = RouterCandidate & { role: RouterSkillRole };
export type ComposeSkillSetInput = {
  boundary: RetrievalBoundary; resolvedNomination?: ResolvedNomination; profile: TaskProfile;
  requirements?: CanonicalRequirement[]; skills: RouterSkillMetadata[]; strict?: boolean;
  installedSkillIds?: Iterable<string>; capabilities?: Iterable<string>; primaryDomainId?: string;
  routingContext?: RoutingContext; fingerprint?: ProjectFingerprint;
  domainCandidates?: DomainCandidate[]; limits?: Partial<RouterLimits>;
};
export type ComposedSkillSet = {
  primary: SelectedRouterCandidate; environment: SelectedRouterCandidate[]; companions: SelectedRouterCandidate[];
  verification: SelectedRouterCandidate[]; agentContext: SelectedRouterCandidate[]; all: SelectedRouterCandidate[];
  selections: PreparedSelections; warnings: string[]; instructionBytes: number;
};
type StrictRequirementKind = "installed-skill" | "lockfile-match" | "strict-contract-v2" | "skill-input" | "capability";
export type ComposeSkillSetResult =
  | { status: "prepared"; composed: ComposedSkillSet; rejections: CandidateRejection[] }
  | { status: "no_matching_skills"; reasonCode: string; rejections: CandidateRejection[] }
  | { status: "decomposition_required"; subtasks: TaskSubtask[]; rejections: CandidateRejection[] }
  | { status: "strict_requirements_unmet"; missing: Array<{ skillId: string; requirement: StrictRequirementKind }>; rejections: CandidateRejection[] }
  | { status: "context_budget_exceeded"; requiredBytes: number; allowedBytes: number; blockingSkillIds: string[]; rejections: CandidateRejection[] };

const CRITERIA_SIGNALS: Record<string, string[]> = {
  "tests-pass": ["test", "verify", "testing", "test-suite", "integration-test", "correctness", "coverage"],
  "static-analysis-pass": ["verify", "static-analysis", "correctness"],
  "security-gates-pass": ["verify", "security", "security-review"],
  "accessibility-gates-pass": ["verify", "accessibility"],
  "performance-measured": ["verify", "performance", "benchmark"],
  "schema-valid": ["verify", "schema", "database-schema"],
  "deployment-smoke-pass": ["verify", "deploy", "deployment", "smoke-test"],
};
const REMOVABLE_ROLES: RouterSkillRole[] = ["agent-context", "companion", "environment", "verification"];
const DEPENDENCY_ROLES = ["environment", "companion", "verification", "agent-context"] as const;

const unique = (values: Iterable<string>) => new Set([...values].map(canonical));
const orderMap = (ids: Iterable<string>) => new Map([...new Set([...ids].map(canonical))].map((id, i) => [id, i]));
const hasId = (ids: string[] | undefined, target: string) => (ids ?? []).some((id) => canonical(id) === canonical(target));
const symmetricConflict = (a: RouterSkillMetadata, b: RouterSkillMetadata) => hasId(a.conflictsWith, b.id) || hasId(b.conflictsWith, a.id);

const hasCycle = (root: RouterSkillMetadata, byId: Map<string, RouterSkillMetadata>) => {
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    const skill = byId.get(canonical(id));
    if (!skill) return true;
    visiting.add(id);
    if ((skill.dependencies ?? []).some(visit)) return true;
    visiting.delete(id); visited.add(id);
    return false;
  };
  return visit(root.id);
};

const dependencyClosure = (root: RouterCandidate, byId: Map<string, RouterCandidate>) => {
  const closure: RouterCandidate[] = [], seen = new Set<string>();
  const visit = (c: RouterCandidate): string | undefined => {
    if (seen.has(c.skill.id)) return undefined;
    seen.add(c.skill.id);
    for (const depId of c.skill.dependencies ?? []) {
      const dep = byId.get(canonical(depId));
      if (!dep) return depId;
      const missing = visit(dep);
      if (missing) return missing;
      closure.push(dep);
    }
    return undefined;
  };
  const missing = visit(root);
  return { closure: [...new Map(closure.map((c) => [c.skill.id, c])).values()], missing };
};

const superseded = <T extends { skill: RouterSkillMetadata }>(selected: T[], primaryId?: string): T[] => {
  const supIds = new Set(selected.flatMap(({ skill }) => skill.supersedes ?? []).map(canonical));
  return selected.filter(({ skill }) => (primaryId && canonical(skill.id) === canonical(primaryId)) || !supIds.has(canonical(skill.id)));
};

const toSelection = (c: RouterCandidate, role: RouterSkillRole): PreparedSkillSelection => ({
  skillId: c.skill.id, displayName: c.skill.displayName, role, domains: c.skill.domains,
  version: c.skill.version, packageChecksum: c.skill.packageChecksum ?? "", score: c.score,
  source: c.skill.source ?? "test-fixture-registry", reasons: c.reasons, verificationStatus: c.verificationStatus,
});

const decomposition = (profile: TaskProfile, candidates: RouterCandidate[], allSkills: RouterSkillMetadata[] = []) => {
  if (profile.subtasks.length < 2) return undefined;
  const primarySkills = [
    ...candidates.filter(({ eligibleRoles }) => eligibleRoles.includes("primary")).map(({ skill }) => skill),
    ...allSkills.filter((s) => s.roles?.includes("primary")),
  ];
  if (primarySkills.some((skill) => profile.subtasks.every((sub) =>
    sub.candidateDomainIds.some((id) => hasId(skill.domains, id)) &&
    sub.actions.every((a) => actionRequirementCovered(a, skill.actions)) &&
    sub.artifactTypes.every((a) => skill.artifactTypes.includes(a))))) return undefined;
  const candidateDomains = new Set(primarySkills.flatMap((s) => s.domains.map(canonical)));
  const covered = profile.subtasks.filter((sub) => sub.candidateDomainIds.some((id) => candidateDomains.has(canonical(id))));
  const allSubtaskDomains = new Set(profile.subtasks.flatMap(({ candidateDomainIds }) => candidateDomainIds.map(canonical)));
  if (covered.length >= 2 && new Set(covered.flatMap(({ candidateDomainIds }) => candidateDomainIds.map(canonical))).size > 1) return profile.subtasks;
  if (!primarySkills.length && allSubtaskDomains.size > 1) return profile.subtasks;
  return covered.length >= 2 && allSubtaskDomains.size >= 2 ? profile.subtasks : undefined;
};

export const assignSelectedRole = (input: {
  candidate: RouterCandidate; requestedRole: Exclude<RouterSkillRole, "primary">;
  profile: TaskProfile; fingerprint?: ProjectFingerprint;
}): Exclude<RouterSkillRole, "primary"> | undefined => {
  if (!input.candidate.eligibleRoles.includes(input.requestedRole)) return undefined;
  if (input.requestedRole === "verification") {
    const s = input.candidate.skill;
    const vocab = unique([...s.actions, ...s.artifactTypes, ...s.intentTags, ...s.qualityGoals]);
    if (!input.profile.acceptanceCriteria.some((c) => (CRITERIA_SIGNALS[c] ?? [c]).some((sig) => vocab.has(sig))) &&
        !input.profile.qualityGoals.some((g) => vocab.has(g))) return undefined;
  }
  return input.requestedRole;
};

const strictMissing = (selected: RouterCandidate[], input: ComposeSkillSetInput) => {
  if (!input.strict) return [];
  const installed = unique(input.installedSkillIds ?? []), caps = unique(input.capabilities ?? []);
  const missing: Array<{ skillId: string; requirement: StrictRequirementKind }> = [];
  for (const { skill } of selected) {
    if (isCoreDomainSkill(skill.domains)) continue;
    if (!installed.has(canonical(skill.id)) || skill.installed === false || skill.source !== "installed") missing.push({ skillId: skill.id, requirement: "installed-skill" });
    if (skill.lockfileMatch !== true || skill.installedFileSetMatch !== true) missing.push({ skillId: skill.id, requirement: "lockfile-match" });
    if (skill.strictContract !== "valid" || !skill.contractMustRead?.length) missing.push({ skillId: skill.id, requirement: "strict-contract-v2" });
    if (skill.contractInputAccepted !== true) missing.push({ skillId: skill.id, requirement: "skill-input" });
    const reqCaps = [...new Set([...(skill.routingRequiredCapabilities ?? skill.requiredCapabilities ?? []), ...(skill.strictPrerequisiteCapabilities ?? [])])];
    if (reqCaps.some((c) => !caps.has(canonical(c)))) missing.push({ skillId: skill.id, requirement: "capability" });
  }
  return missing.filter((item, i, all) => all.findIndex((o) => o.skillId === item.skillId && o.requirement === item.requirement) === i);
};

const applyNominatedRoles = (result: RetrieveSkillCandidatesResult, nominatedRoles?: ResolvedNomination["nominatedRoles"]): RetrieveSkillCandidatesResult => {
  if (!nominatedRoles) return result;
  const rejections = [...result.rejections];
  const candidates = result.candidates.flatMap((c) => {
    const role = nominatedRoles.get(canonical(c.skill.id));
    if (role === undefined) return [c];
    const eligibleRoles = c.eligibleRoles.filter((r) => r === role);
    if (!eligibleRoles.length) { rejections.push({ skillId: c.skill.id, reason: "nominated-role-ineligible" }); return []; }
    return [{ ...c, eligibleRoles }];
  });
  return { candidates, primaryCandidates: candidates.filter(({ eligibleRoles }) => eligibleRoles.includes("primary")), rejections };
};

export const composeSkillSet = (input: ComposeSkillSetInput): ComposeSkillSetResult => {
  const limits = { ...defaultRouterLimits, ...input.limits };
  const nomination = input.resolvedNomination;
  const nominationOrder = orderMap(nomination?.nominationOrder ?? []);
  const nominatedPrimaryIds = unique(nomination?.nominatedPrimarySkillIds ?? []);
  const requiredPrimaryId = nomination?.requiredPrimarySkillId ? canonical(nomination.requiredPrimarySkillId) : undefined;
  const nominatedRoles = nomination?.nominatedRoles;
  const retrieved = applyNominatedRoles(input.boundary.retrieval, nominatedRoles);
  const byId = new Map(retrieved.candidates.map((c) => [canonical(c.skill.id), c]));
  const registryById = new Map(input.skills.map((s) => [canonical(s.id), s]));

  const explicitFailure = (reason: string): ComposeSkillSetResult => ({
    status: "no_matching_skills", reasonCode: explicitSkillChoiceReasonCode(reason), rejections: retrieved.rejections,
  });
  const arbitration = resolvePrimaryArbitration({
    explicitSkillId: requiredPrimaryId,
    eligibilityFacts: buildNominatedPrimaryEligibilityFacts({
      retrieval: retrieved,
      skillIds: [...(requiredPrimaryId !== undefined ? [requiredPrimaryId] : []), ...(nomination ? nomination.nominationOrder : [])],
    }),
    primaryNominationOrder: nomination ? (nomination.primaryNominationOrder.length ? nomination.primaryNominationOrder : nomination.nominationOrder) : [],
  });
  if (arbitration.kind === "explicit-choice-blocked") return explicitFailure(arbitration.baseRejectionReason);

  const primaryCandidates = sortedPrimary(
    retrieved.primaryCandidates, input.requirements, input.routingContext,
    arbitration.kind === "deterministic-fallback" ? undefined : orderMap(arbitration.primaryOrder),
  );
  const reqDecomp = decomposition(input.profile, retrieved.candidates, input.skills);
  if (reqDecomp) return { status: "decomposition_required", subtasks: reqDecomp, rejections: retrieved.rejections };
  if (!primaryCandidates.length) {
    return requiredPrimaryId
      ? explicitFailure(retrieved.rejections.find(({ skillId }) => canonical(skillId) === requiredPrimaryId)?.reason ?? "ineligible")
      : { status: "no_matching_skills", reasonCode: "no-primary-candidate", rejections: retrieved.rejections };
  }

  const dedupedReqs = dedupeRequirements(input.requirements ?? []);
  const explicitReqs = dedupedReqs.filter(({ requirementClass }) => requirementClass === "explicit");
  const totalExplicitWeight = explicitReqs.reduce((s, r) => s + effectiveRequirementWeight(r), 0);
  const requestedActions = dedupedReqs.filter(({ kind, requirementClass }) => kind === "action" && requirementClass !== "context");
  const nominatedIdsFor = (role: RouterSkillRole) => new Set([...(nominatedRoles ?? [])].filter(([, r]) => r === role).map(([id]) => canonical(id)));
  const nominatedCompanionIds = nominatedIdsFor("companion");
  const nominatedVerificationIds = nominatedIdsFor("verification");
  const coreSkills = input.skills.filter((s) => isCoreDomainSkill(s.domains)).sort((a, b) => a.id.localeCompare(b.id)).slice(0, limits.maxCoreSkills);
  const rejectPrimary = (skillId: string, reason: string) => {
    retrieved.rejections.push({ skillId, reason });
    return requiredPrimaryId === canonical(skillId) ? explicitFailure(reason) : undefined;
  };

  primaryLoop: for (const primary of primaryCandidates) {
    if (hasCycle(primary.skill, registryById)) { const r = rejectPrimary(primary.skill.id, "dependency-cycle"); if (r) return r; continue; }
    const closure = dependencyClosure(primary, byId);
    if (closure.missing) { const r = rejectPrimary(primary.skill.id, "missing-dependency"); if (r) return r; continue; }
    if ([primary, ...closure.closure].some(({ skill }) => skill.riskLevel === "high" || skill.riskLevel === "block" || skill.auditPassed === false)) {
      const r = rejectPrimary(primary.skill.id, "dependency-blocked"); if (r) return r; continue;
    }

    const assignedRequired: SelectedRouterCandidate[] = [{ ...primary, role: "primary" }];
    for (const dep of closure.closure) {
      const role = DEPENDENCY_ROLES.find((requestedRole) => assignSelectedRole({ candidate: dep, requestedRole, profile: input.profile, fingerprint: input.fingerprint }));
      if (!role) { const r = rejectPrimary(primary.skill.id, "dependency-role-unassignable"); if (r) return r; continue primaryLoop; }
      assignedRequired.push({ ...dep, role });
    }
    const dedupedRequired = superseded([...new Map(assignedRequired.map((c) => [c.skill.id, c])).values()], primary.skill.id);
    if (!dedupedRequired.some(({ role }) => role === "primary")) { const r = rejectPrimary(primary.skill.id, "primary-superseded"); if (r) return r; continue; }
    if (dedupedRequired.some((l, i) => dedupedRequired.slice(i + 1).some((r) => symmetricConflict(l.skill, r.skill)))) {
      const r = rejectPrimary(primary.skill.id, "skill-conflict"); if (r) return r; continue;
    }

    const selectedIds = new Set(dedupedRequired.map(({ skill }) => skill.id));
    const optional = (role: RouterSkillRole) => retrieved.candidates
      .filter(({ eligibleRoles, skill }) => eligibleRoles.includes(role) && !selectedIds.has(skill.id) && (!input.strict || skill.source === "installed" || nominatedRoles?.get(canonical(skill.id)) === role))
      .sort((a, b) => {
        const nomDelta = (nominationOrder.get(canonical(a.skill.id)) ?? Infinity) - (nominationOrder.get(canonical(b.skill.id)) ?? Infinity);
        if (nomDelta !== 0 && Number.isFinite(nomDelta)) return nomDelta;
        if (role === "verification") {
          const covDelta = calculateRequirementCoverage({ requirements: explicitReqs, skill: b.skill, routingContext: input.routingContext }).covered.length -
            calculateRequirementCoverage({ requirements: explicitReqs, skill: a.skill, routingContext: input.routingContext }).covered.length;
          if (covDelta !== 0) return covDelta;
        }
        return b.score - a.score || a.skill.id.localeCompare(b.skill.id);
      });
    const add = (candidate: RouterCandidate, role: Exclude<RouterSkillRole, "primary">) => {
      if (selectedIds.has(candidate.skill.id)) return "already-selected" as const;
      if (dedupedRequired.some(({ skill }) => symmetricConflict(skill, candidate.skill))) return "skill-conflict" as const;
      dedupedRequired.push({ ...candidate, role }); selectedIds.add(candidate.skill.id);
      return undefined;
    };

    for (const c of optional("environment").slice(0, limits.maxEnvironmentSkills)) add(c, "environment");
    if (optional("companion").some(({ skill }) => hasId(primary.skill.complements, skill.id) && symmetricConflict(primary.skill, skill))) {
      const r = rejectPrimary(primary.skill.id, "skill-conflict"); if (r) return r; continue;
    }
    for (const c of optional("companion").filter(({ skill }) => nominatedCompanionIds.has(canonical(skill.id)))) {
      if (dedupedRequired.filter(({ role }) => role === "companion").length >= limits.maxTaskCompanions) { retrieved.rejections.push({ skillId: c.skill.id, reason: "role-limit" }); continue; }
      const rej = add(c, "companion");
      if (rej && rej !== "already-selected") retrieved.rejections.push({ skillId: c.skill.id, reason: rej });
    }

    const primaryDomain = canonical(primary.skill.domains.find((d) => canonical(d) === canonical(input.primaryDomainId ?? "")) ?? primary.skill.domains[0] ?? input.primaryDomainId ?? "");
    const coverageKeys = (cands: SelectedRouterCandidate[]) => new Set(cands.flatMap((c) =>
      calculateRequirementCoverage({ requirements: explicitReqs, skill: c.skill, routingContext: input.routingContext }).covered.map(requirementKey)));
    while (totalExplicitWeight > 0 && dedupedRequired.filter(({ role }) => role === "companion").length < limits.maxTaskCompanions) {
      const covered = coverageKeys(dedupedRequired);
      const best = optional("companion").flatMap((candidate) => {
        if (!hasId(candidate.skill.domains, primaryDomain)) return [];
        if (requestedActions.length && !requestedActions.some((r) => actionRequirementCovered(r.id as TaskAction, candidate.skill.actions))) return [];
        if (dedupedRequired.some(({ skill }) => symmetricConflict(skill, candidate.skill) || hasId(skill.supersedes, candidate.skill.id) || hasId(candidate.skill.supersedes, skill.id))) return [];
        const cov = calculateRequirementCoverage({ requirements: explicitReqs, skill: candidate.skill, routingContext: input.routingContext });
        const newlyCovered = cov.covered.filter((r) => !covered.has(requirementKey(r)));
        const newWeight = newlyCovered.reduce((s, r) => s + effectiveRequirementWeight(r), 0);
        const marginal = newWeight / totalExplicitWeight;
        if (marginal < 0.15) return [];
        const overlapPenalty = cov.covered.filter((r) => covered.has(requirementKey(r))).reduce((s, r) => s + effectiveRequirementWeight(r), 0) / totalExplicitWeight;
        const compBonus = hasId(primary.skill.complements, candidate.skill.id) ? 0.08 : hasId(candidate.skill.complements, primary.skill.id) ? 0.04 : 0;
        return [{ candidate, newlyCovered, newWeight, companionScore: 0.65 * candidate.score + 0.27 * marginal + compBonus - 0.10 * overlapPenalty }];
      }).sort((a, b) =>
        b.companionScore - a.companionScore || b.newWeight - a.newWeight || b.candidate.score - a.candidate.score ||
        (b.candidate.skill.qualityScore ?? 0) - (a.candidate.skill.qualityScore ?? 0) || a.candidate.skill.id.localeCompare(b.candidate.skill.id))[0];
      if (!best) break;
      add({ ...best.candidate, reasons: [...new Set([...best.candidate.reasons, ...best.newlyCovered.map((r) => `coverage-add:${r.id}`)])] }, "companion");
    }

    for (const c of optional("verification")) {
      const isNom = nominatedVerificationIds.has(canonical(c.skill.id));
      if (dedupedRequired.filter(({ role }) => role === "verification").length >= limits.maxVerificationSkills) { if (isNom) retrieved.rejections.push({ skillId: c.skill.id, reason: "role-limit" }); continue; }
      if (!assignSelectedRole({ candidate: c, requestedRole: "verification", profile: input.profile, fingerprint: input.fingerprint })) { if (isNom) retrieved.rejections.push({ skillId: c.skill.id, reason: "nominated-role-ineligible" }); continue; }
      const rej = add(c, "verification");
      if (rej && rej !== "already-selected" && isNom) retrieved.rejections.push({ skillId: c.skill.id, reason: rej });
    }
    for (const c of optional("agent-context").slice(0, limits.maxAgentContextSkills)) add(c, "agent-context");

    const protectedIds = new Set([primary.skill.id, ...closure.closure.map(({ skill }) => skill.id)]);
    let selected = superseded(dedupedRequired, primary.skill.id);
    const afterSupIds = new Set(selected.map(({ skill }) => canonical(skill.id)));
    for (const c of dedupedRequired) if (!afterSupIds.has(canonical(c.skill.id)) && nominatedRoles?.has(canonical(c.skill.id))) retrieved.rejections.push({ skillId: c.skill.id, reason: "superseded" });

    const removeWeakest = (reason: "skill-limit" | "context-budget-exceeded") => {
      for (const role of REMOVABLE_ROLES) {
        if (role === "verification" && input.profile.acceptanceCriteria.length > 0) continue;
        const idx = selected.map((candidate, i) => ({ candidate, i })).filter(({ candidate }) => candidate.role === role && !protectedIds.has(candidate.skill.id))
          .sort((a, b) => a.candidate.score - b.candidate.score || b.candidate.skill.id.localeCompare(a.candidate.skill.id))[0]?.i;
        if (idx !== undefined) {
          const [removed] = selected.splice(idx, 1);
          if (removed && nominatedRoles?.has(canonical(removed.skill.id))) retrieved.rejections.push({ skillId: removed.skill.id, reason });
          return true;
        }
      }
      return false;
    };

    while (selected.length > limits.maxTotalSelectedSkills && removeWeakest("skill-limit")) {}
    if (selected.length > limits.maxTotalSelectedSkills) { const r = rejectPrimary(primary.skill.id, "skill-limit"); if (r) return r; continue; }

    for (const core of coreSkills) {
      const conflicting = selected.find(({ skill }) => symmetricConflict(skill, core));
      if (!conflicting) continue;
      retrieved.rejections.push({ skillId: conflicting.skill.id, reason: "skill-conflict" });
      if (requiredPrimaryId === canonical(conflicting.skill.id)) return explicitFailure("skill-conflict");
      if (conflicting.role === "primary") continue primaryLoop;
      selected = selected.filter(({ skill }) => canonical(skill.id) !== canonical(conflicting.skill.id));
    }

    const coreSelections: SelectedRouterCandidate[] = coreSkills.filter((s) => !selected.some(({ skill }) => canonical(skill.id) === canonical(s.id)))
      .map((skill) => ({ skill, score: 0, eligibleRoles: ["agent-context"] as const, reasons: ["core-always-included"], missingCapabilities: [], missingOptionalCapabilities: [], verificationStatus: "guidance-only" as const, role: "agent-context" as const }));
    selected = [...coreSelections, ...selected];
    for (const core of coreSelections) protectedIds.add(core.skill.id);

    const sumBytes = () => selected.reduce((sum, c) => sum + (c.skill.instructionBytes ?? 0), 0);
    let requiredBytes = sumBytes();
    while (requiredBytes > limits.maxInstructionBytes && removeWeakest("context-budget-exceeded")) requiredBytes = sumBytes();
    if (requiredBytes > limits.maxInstructionBytes) {
      const blockingSkillIds = selected.filter(({ skill }) => protectedIds.has(skill.id)).map(({ skill }) => skill.id);
      if (!nominatedPrimaryIds.has(canonical(primary.skill.id)) || requiredPrimaryId === canonical(primary.skill.id)) {
        return { status: "context_budget_exceeded", requiredBytes, allowedBytes: limits.maxInstructionBytes, blockingSkillIds, rejections: retrieved.rejections };
      }
      retrieved.rejections.push({ skillId: primary.skill.id, reason: "context-budget-exceeded" });
      continue;
    }

    const missing = strictMissing(selected, input);
    if (missing.length) return { status: "strict_requirements_unmet", missing, rejections: retrieved.rejections };

    const finalCovered = coverageKeys(selected);
    const warnings = [...new Set([
      ...selected.flatMap((c) => c.missingOptionalCapabilities.map((cap) => `capability-missing:${cap}`)),
      ...explicitReqs.filter((r) => effectiveRequirementWeight(r) >= 0.6 && !finalCovered.has(requirementKey(r))).map((r) => `uncovered-requirement:${r.kind}:${r.id}`),
    ])];
    const byRole = (role: RouterSkillRole) => selected.filter((c) => c.role === role);
    const selectedPrimary = selected.find(({ role }) => role === "primary")!;
    const environment = byRole("environment"), companions = byRole("companion"), verification = byRole("verification"), agentContext = byRole("agent-context");
    return {
      status: "prepared",
      composed: {
        primary: selectedPrimary, environment, companions, verification, agentContext, all: selected,
        selections: {
          primary: toSelection(selectedPrimary, "primary"),
          environment: environment.map((c) => toSelection(c, "environment")),
          companions: companions.map((c) => toSelection(c, "companion")),
          verification: verification.map((c) => toSelection(c, "verification")),
          agentContext: agentContext.map((c) => toSelection(c, "agent-context")),
        },
        warnings, instructionBytes: requiredBytes,
      },
      rejections: retrieved.rejections,
    };
  }
  return requiredPrimaryId
    ? explicitFailure("candidate-constraints-unsatisfied")
    : { status: "no_matching_skills", reasonCode: "candidate-constraints-unsatisfied", rejections: retrieved.rejections };
};

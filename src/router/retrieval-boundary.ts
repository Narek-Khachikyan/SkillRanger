import type { RetrieveSkillCandidatesInput, RetrieveSkillCandidatesResult, RouterCandidate } from "./retrieval.ts";
import { buildNominatedPrimaryEligibilityFacts, retrieveSkillCandidates } from "./retrieval.ts";
import type { NominatedPrimaryEligibilityFacts } from "./nomination-resolution.ts";
import { canonical } from "./canonical.ts";

export type RetrievalBoundary = {
  retrieval: RetrieveSkillCandidatesResult;
  eligibilityFacts: (skillIds: Iterable<string>) => NominatedPrimaryEligibilityFacts[];
};
export type TestRetrievalBoundaryInput = { candidates: RouterCandidate[] };

const toBoundary = (retrieval: RetrieveSkillCandidatesResult): RetrievalBoundary => ({
  retrieval,
  eligibilityFacts: (skillIds) => buildNominatedPrimaryEligibilityFacts({ retrieval, skillIds }),
});

export const createRetrievalBoundary = (input: RetrieveSkillCandidatesInput): RetrievalBoundary => {
  const nominatedPrimaryIds = new Set([...(input.nominatedPrimarySkillIds ?? input.nominatedSkillIds ?? [])].map(canonical));
  return toBoundary(retrieveSkillCandidates(
    input.strict ? { ...input, strict: false, deferRequiredCapabilities: !(nominatedPrimaryIds.size > 0) } : input,
  ));
};

export const createTestRetrievalBoundary = (input: TestRetrievalBoundaryInput): RetrievalBoundary => toBoundary({
  candidates: input.candidates,
  primaryCandidates: input.candidates.filter(({ eligibleRoles }) => eligibleRoles.includes("primary")),
  rejections: [],
});

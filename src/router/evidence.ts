import type { RequiredEvidenceKind, RequiredEvidenceRef, RequiredEvidenceSource } from "../domains/types.ts";
import type { RoutingContext } from "./context.ts";
import type { MatchedRoutingSignal } from "./vocabulary/match.ts";

export type AvailableEvidence = { kind: RequiredEvidenceRef["kind"]; id: string; source: RequiredEvidenceSource };
export type RequiredEvidenceDecision = { allowed: boolean; required: RequiredEvidenceRef[]; missing: RequiredEvidenceRef[]; reasons: string[] };

const kinds = new Set<RequiredEvidenceKind>(["domain", "action", "artifact", "intent", "technology", "quality", "constraint", "acceptance"]);
const sources = new Set<RequiredEvidenceSource>(["prompt-exact", "prompt-normalized", "prompt-inferred"]);
const refKey = (r: RequiredEvidenceRef) => `${r.kind}\0${r.id}\0${r.allowedSources.join(",")}`;
const evKey = (e: AvailableEvidence) => `${e.kind}\0${e.id}\0${e.source}`;
const dedupeRefs = (refs: RequiredEvidenceRef[]) => [...new Map(refs.map((r) => [refKey(r), { ...r, allowedSources: [...r.allowedSources] }])).values()]
  .sort((a, b) => refKey(a).localeCompare(refKey(b)));

export const collectAvailableEvidence = (input: { matchedSignals: MatchedRoutingSignal[] }): AvailableEvidence[] => {
  const values = input.matchedSignals.flatMap((s): AvailableEvidence[] =>
    s.evidenceEligible && kinds.has(s.kind) && sources.has(s.source as RequiredEvidenceSource)
      ? [{ kind: s.kind, id: s.id, source: s.source as RequiredEvidenceSource }] : []);
  return [...new Map(values.map((e) => [evKey(e), e])).values()].sort((a, b) => evKey(a).localeCompare(evKey(b)));
};

export const requiredEvidenceForCandidate = (input: { routingContext: RoutingContext; candidateId: string; candidateDomainIds: string[] }): RequiredEvidenceRef[] =>
  dedupeRefs(input.candidateDomainIds.flatMap((id) =>
    input.routingContext.domains.get(id)?.ownership.filter(({ primarySkill }) => primarySkill === input.candidateId).flatMap(({ requiresEvidence }) => requiresEvidence) ?? []));

export const evaluateRequiredEvidence = (input: { required: RequiredEvidenceRef[]; available: AvailableEvidence[] }): RequiredEvidenceDecision => {
  const available = new Set(input.available.map(evKey));
  const required = dedupeRefs(input.required);
  const missing = required.filter((r) => !r.allowedSources.some((source) => available.has(evKey({ kind: r.kind, id: r.id, source }))));
  return { allowed: !missing.length, required, missing, reasons: missing.map(({ kind, id }) => `missing-required-evidence:${kind}:${id}`) };
};

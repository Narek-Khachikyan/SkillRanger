import type { RoutingContext } from "./context.ts";
import type { CanonicalRequirement } from "./requirements.ts";
import { routerRecordDigest } from "./store.ts";
import type { MatchedRoutingSignal } from "./vocabulary/match.ts";
import type { NormalizedText } from "./vocabulary/normalize.ts";

export type InternalTaskSegment = {
  id: string; originalStart: number; originalEnd: number; requirements: CanonicalRequirement[];
  matchedSignals: MatchedRoutingSignal[]; explicitDomainIds: string[]; candidateDomainIds: string[];
  primaryDomainId?: string; head: boolean;
};

const kindOrder = ["action", "artifact", "intent", "technology", "quality"] as const;
const boundaryOrder = [";", "then", "потом", ",", "and", "и"] as const;
const DOMAIN_SIGNAL_KINDS = new Set(["artifact", "intent", "technology", "quality"]);
const reqKey = (r: CanonicalRequirement) => `${r.kind}:${r.id}`;

export const taskSegmentId = (input: Pick<InternalTaskSegment, "requirements" | "candidateDomainIds" | "primaryDomainId">) => {
  const digest = routerRecordDigest({
    requirements: [...input.requirements].sort((a, b) => reqKey(a).localeCompare(reqKey(b)))
      .map(({ kind, id, confidence, requirementClass }) => ({ kind, id, confidence, requirementClass })),
    candidateDomainIds: [...input.candidateDomainIds],
    ...(input.primaryDomainId ? { primaryDomainId: input.primaryDomainId } : {}),
  });
  return `task-${digest.slice(7, 19)}`;
};

const makeSegment = (
  originalStart: number, originalEnd: number, signals: MatchedRoutingSignal[],
  allReqs: CanonicalRequirement[], context: RoutingContext,
): InternalTaskSegment => {
  const signalKeys = new Set(signals.map(({ kind, id }) => `${kind}:${id}`));
  const requirements = allReqs.filter((r) => signalKeys.has(reqKey(r)))
    .sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.id.localeCompare(b.id));
  const explicitDomainIds = [...new Set(signals.filter(({ kind, source }) => kind === "domain" && source !== "host-semantic").map(({ id }) => id))];
  const candidateDomainIds = [...new Set(signals.flatMap((s) =>
    s.kind === "domain" && context.domains.has(s.id) ? [s.id]
      : DOMAIN_SIGNAL_KINDS.has(s.kind) ? s.ownerIds.filter((id) => context.domains.has(id) && id !== "core") : []))];
  const head = signals.some((s) => s.source !== "host-semantic" && (
    s.kind === "domain" || ((s.kind === "action" || s.kind === "artifact") &&
      requirements.some((r) => r.kind === s.kind && r.id === s.id && r.requirementClass !== "context"))));
  const seg = { id: "", originalStart, originalEnd, requirements, matchedSignals: signals, explicitDomainIds, candidateDomainIds, head };
  return { ...seg, id: taskSegmentId(seg) };
};

export const segmentAnalyzedTask = (input: {
  text: NormalizedText; signals: MatchedRoutingSignal[]; requirements: CanonicalRequirement[]; context: RoutingContext;
}): InternalTaskSegment[] => {
  const boundaries = input.text.boundaries
    .filter((b) => !input.signals.some((s) => s.originalStart < b.originalStart && b.originalEnd < s.originalEnd))
    .sort((a, b) => a.originalStart - b.originalStart || boundaryOrder.indexOf(a.separator) - boundaryOrder.indexOf(b.separator));
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (const b of boundaries) {
    if (b.tokenIndex > start) ranges.push({ start, end: b.tokenIndex });
    start = Math.max(start, b.tokenIndex + (b.separator !== "," && b.separator !== ";" ? 1 : 0));
  }
  if (start < input.text.tokens.length) ranges.push({ start, end: input.text.tokens.length });

  const segments = ranges.filter((r) => r.end > r.start).map((r) => {
    const oStart = input.text.tokens[r.start].originalStart;
    const oEnd = input.text.tokens[r.end - 1].originalEnd;
    return makeSegment(oStart, oEnd, input.signals.filter((s) => s.originalStart >= oStart && s.originalEnd <= oEnd), input.requirements, input.context);
  }).filter(({ matchedSignals }) => matchedSignals.length > 0);

  const headIndexes = segments.flatMap((s, i) => s.head ? [i] : []);
  const mergeGroup = (group: InternalTaskSegment[]) => makeSegment(
    Math.min(...group.map((s) => s.originalStart)),
    Math.max(...group.map((s) => s.originalEnd)),
    group.flatMap((s) => s.matchedSignals).sort((a, b) => a.originalStart - b.originalStart),
    input.requirements, input.context,
  );
  if (!headIndexes.length) return segments.length ? [mergeGroup(segments)] : [];

  const attached = new Map<number, InternalTaskSegment[]>(headIndexes.map((i) => [i, [segments[i]]]));
  segments.forEach((seg, i) => {
    if (seg.head) return;
    const prev = headIndexes.filter((hi) => hi < i).at(-1);
    const next = headIndexes.find((hi) => hi > i);
    const target = prev === undefined ? next : next === undefined ? prev
      : seg.originalStart - segments[prev].originalEnd <= segments[next].originalStart - seg.originalEnd ? prev : next;
    if (target !== undefined) attached.get(target)?.push(seg);
  });
  return headIndexes.map((i) => mergeGroup(attached.get(i) ?? [segments[i]]));
};

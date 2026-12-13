import type { EvidenceSignalSource } from "../../domains/types.ts";
import type { RoutingSignalKind, RoutingVocabularyEntry, RoutingVocabularyLocale } from "./types.ts";
import { normalizeRoutingText, type NormalizedText } from "./normalize.ts";

export type OwnedRoutingVocabularyEntry = Omit<RoutingVocabularyEntry, "locale"> & {
  locales: RoutingVocabularyLocale[]; ownerIds: string[]; localeMultiplier: number;
  origin: "explicit" | "baseline"; evidenceEligible: boolean;
};
export type CompiledRoutingClaim = { entry: OwnedRoutingVocabularyEntry; normalizedPhrase: string; tokenLength: number; negative: boolean };
export type RoutingTrieNode = { children: ReadonlyMap<string, RoutingTrieNode>; claims: ReadonlyArray<CompiledRoutingClaim> };
export type CompiledRoutingVocabulary = { root: RoutingTrieNode; maxPhraseTokens: number; phraseCount: number };
export type RoutingSuppression = { signalKind: RoutingSignalKind; id: string; start: number; end: number; originalStart: number; originalEnd: number };
export type MatchedRoutingSignal = {
  kind: RoutingSignalKind; id: string; confidence: number; source: Exclude<EvidenceSignalSource, "fingerprint">;
  evidenceEligible: boolean; phrase: string; ownerIds: string[];
  start: number; end: number; originalStart: number; originalEnd: number;
};
export type RoutingMatchResult = { signals: MatchedRoutingSignal[]; suppressions: RoutingSuppression[]; protectedBoundaryIndexes: number[]; operationCount: number };

type MutableTrieNode = { children: Map<string, MutableTrieNode>; claims: CompiledRoutingClaim[] };
type Candidate = { claim: CompiledRoutingClaim; tokenStart: number; tokenEnd: number; start: number; end: number; originalStart: number; originalEnd: number };

const kindPrecedence: RoutingSignalKind[] = ["intent", "artifact", "technology", "quality", "action", "domain", "constraint", "acceptance"];
const entryOrder = (a: CompiledRoutingClaim, b: CompiledRoutingClaim) =>
  b.tokenLength - a.tokenLength || b.normalizedPhrase.length - a.normalizedPhrase.length ||
  (b.entry.priority ?? 50) - (a.entry.priority ?? 50) || (b.entry.weight ?? 1) - (a.entry.weight ?? 1) ||
  kindPrecedence.indexOf(a.entry.kind) - kindPrecedence.indexOf(b.entry.kind) ||
  (a.entry.ownerIds[0] ?? "").localeCompare(b.entry.ownerIds[0] ?? "") || a.entry.id.localeCompare(b.entry.id);

export const compileRoutingVocabulary = (entries: OwnedRoutingVocabularyEntry[]): CompiledRoutingVocabulary => {
  const root: MutableTrieNode = { children: new Map(), claims: [] };
  let maxPhraseTokens = 0, phraseCount = 0;
  const insert = (entry: OwnedRoutingVocabularyEntry, phrase: string, negative: boolean) => {
    const tokens = normalizeRoutingText(phrase).tokens.map(({ value }) => value);
    if (!tokens.length) return;
    let node = root;
    for (const token of tokens) {
      let child = node.children.get(token);
      if (!child) { child = { children: new Map(), claims: [] }; node.children.set(token, child); }
      node = child;
    }
    node.claims.push({ entry, normalizedPhrase: tokens.join(" "), tokenLength: tokens.length, negative });
    maxPhraseTokens = Math.max(maxPhraseTokens, tokens.length);
    phraseCount += 1;
  };
  for (const entry of entries) {
    for (const p of entry.phrases) insert(entry, p, false);
    for (const p of entry.negativePhrases ?? []) insert(entry, p, true);
  }
  const freeze = (n: MutableTrieNode): RoutingTrieNode => ({
    children: new Map([...n.children.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, c]) => [k, freeze(c)])),
    claims: [...n.claims].sort(entryOrder),
  });
  return { root: freeze(root), maxPhraseTokens, phraseCount };
};

const candidateOrder = (a: Candidate, b: Candidate) => entryOrder(a.claim, b.claim) || a.start - b.start || a.end - b.end;
const overlaps = (a: Candidate, b: Candidate) => a.start < b.end && b.start < a.end;

export const matchRoutingVocabulary = ({ text, vocabulary }: { text: NormalizedText; vocabulary: CompiledRoutingVocabulary }): RoutingMatchResult => {
  const candidates: Candidate[] = [];
  let operationCount = 0;
  for (let start = 0; start < text.tokens.length; start += 1) {
    let node: RoutingTrieNode | undefined = vocabulary.root;
    const maxEnd = Math.min(text.tokens.length, start + vocabulary.maxPhraseTokens);
    for (let end = start; end < maxEnd; end += 1) {
      operationCount += 1;
      node = node.children.get(text.tokens[end].value);
      if (!node) break;
      const first = text.tokens[start], last = text.tokens[end];
      for (const claim of node.claims) {
        candidates.push({ claim, tokenStart: start, tokenEnd: end + 1, start: first.normalizedStart, end: last.normalizedEnd, originalStart: first.originalStart, originalEnd: last.originalEnd });
      }
    }
  }

  const negatives = candidates.filter(({ claim }) => claim.negative), suppressed: Candidate[] = [];
  const unsuppressed = candidates.filter((pos) => {
    if (pos.claim.negative) return false;
    const hit = negatives.some((neg) => neg.claim.entry === pos.claim.entry && (
      overlaps(neg, pos) || (neg.tokenEnd <= pos.tokenStart && pos.tokenStart - neg.tokenEnd <= 3 && !text.boundaries.some(({ tokenIndex }) => tokenIndex >= neg.tokenEnd && tokenIndex <= pos.tokenStart))
    ));
    if (hit) suppressed.push(pos);
    return !hit;
  });

  const selected: Candidate[] = [];
  for (const c of unsuppressed.sort(candidateOrder)) {
    if (!selected.some((e) => e.claim.entry.kind === c.claim.entry.kind && overlaps(e, c) && !(e.start === c.start && e.end === c.end))) selected.push(c);
  }
  selected.sort((a, b) => a.start - b.start || candidateOrder(a, b));

  const deduped = new Map<string, MatchedRoutingSignal>();
  for (const c of selected) {
    const orig = text.original.slice(c.originalStart, c.originalEnd).normalize("NFKC").toLocaleLowerCase("und");
    const source = c.claim.entry.phrases.some((p) => p.normalize("NFKC").toLocaleLowerCase("und") === orig) ? "prompt-exact" as const : "prompt-normalized" as const;
    const confidence = Math.min(1, (c.claim.entry.weight ?? 1) * c.claim.entry.localeMultiplier);
    const key = `${c.claim.entry.kind}\0${c.claim.entry.id}\0${source}\0${c.start}\0${c.end}`;
    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, {
        kind: c.claim.entry.kind, id: c.claim.entry.id, confidence, source, evidenceEligible: c.claim.entry.evidenceEligible,
        phrase: c.claim.normalizedPhrase, ownerIds: [...c.claim.entry.ownerIds].sort(),
        start: c.start, end: c.end, originalStart: c.originalStart, originalEnd: c.originalEnd,
      });
    } else {
      existing.confidence = Math.max(existing.confidence, confidence);
      existing.ownerIds = [...new Set([...existing.ownerIds, ...c.claim.entry.ownerIds])].sort();
      existing.evidenceEligible ||= c.claim.entry.evidenceEligible;
    }
  }
  return {
    signals: [...deduped.values()],
    suppressions: suppressed.map((c) => ({ signalKind: c.claim.entry.kind, id: c.claim.entry.id, start: c.start, end: c.end, originalStart: c.originalStart, originalEnd: c.originalEnd })),
    protectedBoundaryIndexes: text.boundaries.flatMap((b, i) => selected.some(({ tokenStart, tokenEnd }) => tokenStart < b.tokenIndex && b.tokenIndex < tokenEnd) ? [i] : []),
    operationCount,
  };
};

export const buildCanonicalBaselineEntries = (input: {
  ownerId: string; claims: Array<{ kind: RoutingSignalKind; id: string }>; domainAliases?: string[];
}): OwnedRoutingVocabularyEntry[] => {
  const uniquePhrases = (phrases: string[]) => phrases.filter((p, i, all) => all.findIndex((c) => normalizeRoutingText(c).normalized === normalizeRoutingText(p).normalized) === i);
  const make = (kind: RoutingSignalKind, id: string, raw: string[]): OwnedRoutingVocabularyEntry => ({
    kind, id, phrases: uniquePhrases(raw), locales: ["mixed"], ownerIds: [input.ownerId],
    localeMultiplier: 1, origin: "baseline", evidenceEligible: false, weight: 1, priority: 0,
  });
  const result = input.claims.map(({ kind, id }) => make(kind, id, [id, id.replace(/[-_]+/gu, " ")]));
  const domain = input.domainAliases?.length ? input.claims.find(({ kind }) => kind === "domain") : undefined;
  if (domain) result.push(make("domain", domain.id, input.domainAliases!.flatMap((a) => [a, a.replace(/[-_]+/gu, " ")])));
  return result;
};

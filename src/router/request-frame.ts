import type { MatchedRoutingSignal, RoutingSuppression } from "./vocabulary/match.ts";
import type { NormalizedText } from "./vocabulary/normalize.ts";

export type RequestFrameMatch = { phrase: string; start: number; end: number; originalStart: number; originalEnd: number };

const requestFrames = [
  "дай мне", "мне нужен", "мне нужна", "мне нужно", "give me", "i want", "i need", "need an", "need a",
  "дай", "хочу", "нужен", "нужна", "нужно",
].map((phrase) => ({ phrase, tokens: phrase.split(" ") }))
  .sort((a, b) => b.tokens.length - a.tokens.length || a.phrase.localeCompare(b.phrase));

const tokenRange = (text: NormalizedText, signal: MatchedRoutingSignal) => {
  const tokenStart = text.tokens.findIndex(({ normalizedEnd }) => normalizedEnd > signal.start);
  let tokenEnd = tokenStart;
  while (tokenEnd < text.tokens.length && text.tokens[tokenEnd].normalizedStart < signal.end) tokenEnd += 1;
  return { tokenStart, tokenEnd };
};

export const inferRequestFrameActions = (input: {
  text: NormalizedText; matchedSignals: MatchedRoutingSignal[];
  suppressions: RoutingSuppression[]; creatableArtifactIds: ReadonlySet<string>;
}): MatchedRoutingSignal[] => {
  const { text, matchedSignals } = input;
  const boundaries = text.boundaries
    .filter((b) => !matchedSignals.some((s) => {
      const { tokenStart, tokenEnd } = tokenRange(text, s);
      return (tokenStart < b.tokenIndex && b.tokenIndex < tokenEnd) ||
        (b.separator !== "," && b.separator !== ";" && tokenStart <= b.tokenIndex && b.tokenIndex < tokenEnd);
    }))
    .map(({ tokenIndex }) => tokenIndex)
    .sort((a, b) => a - b);
  const segFor = (idx: number) => boundaries.filter((b) => b <= idx).length;
  const explicitActionSegs = new Set(matchedSignals.filter(({ kind }) => kind === "action").map((s) => segFor(tokenRange(text, s).tokenStart)));
  const artifacts = matchedSignals
    .filter((s) => s.kind === "artifact" && input.creatableArtifactIds.has(s.id))
    .map((signal) => ({ signal, ...tokenRange(text, signal) }))
    .sort((a, b) => a.signal.start - b.signal.start || b.signal.end - a.signal.end || a.signal.id.localeCompare(b.signal.id));

  const frames: Array<RequestFrameMatch & { tokenStart: number; tokenEnd: number }> = [];
  for (let i = 0; i < text.tokens.length; i += 1) {
    const m = requestFrames.find(({ tokens }) => tokens.every((t, off) => text.tokens[i + off]?.value === t));
    if (!m) continue;
    const first = text.tokens[i], last = text.tokens[i + m.tokens.length - 1];
    frames.push({
      phrase: m.phrase, tokenStart: i, tokenEnd: i + m.tokens.length,
      start: first.normalizedStart, end: last.normalizedEnd,
      originalStart: first.originalStart, originalEnd: last.originalEnd,
    });
  }

  const emitted = new Set<number>();
  const inferred: MatchedRoutingSignal[] = [];
  for (const frame of frames.sort((a, b) => a.start - b.start || b.end - a.end)) {
    const seg = segFor(frame.tokenStart);
    if (explicitActionSegs.has(seg) || emitted.has(seg)) continue;
    const prev = text.tokens.slice(Math.max(0, frame.tokenStart - 2), frame.tokenStart).map((t) => t.value);
    if (["не", "нет", "no", "not"].includes(prev.at(-1) ?? "") || ["do not", "don t"].includes(prev.join(" "))) continue;
    const artifact = artifacts.find((c) => c.signal.start >= frame.end && segFor(c.tokenStart) === seg);
    if (!artifact) continue;
    const artPrev = text.tokens.slice(Math.max(0, artifact.tokenStart - 2), artifact.tokenStart).map((t) => t.value);
    if (["без", "no", "without"].includes(artPrev.at(-1) ?? "") || /^without (?:a|an|the)$/u.test(artPrev.join(" "))) continue;
    if (input.suppressions.some((s) => s.signalKind === "action" && s.id === "create" && s.originalStart < artifact.signal.originalEnd && frame.originalStart < s.originalEnd)) continue;
    inferred.push({
      kind: "action", id: "create", confidence: 0.75, source: "prompt-inferred", evidenceEligible: true,
      phrase: frame.phrase, ownerIds: ["core"], start: frame.start, end: frame.end,
      originalStart: frame.originalStart, originalEnd: frame.originalEnd,
    });
    emitted.add(seg);
  }
  return inferred;
};

export type NormalizedText = {
  original: string;
  normalized: string;
  tokens: Array<{ value: string; normalizedStart: number; normalizedEnd: number; originalStart: number; originalEnd: number }>;
  boundaries: Array<{ separator: "," | ";" | "and" | "и" | "then" | "потом"; tokenIndex: number; originalStart: number; originalEnd: number }>;
};

type MappedPart = { text: string; originalStart: number; originalEnd: number };
const dash = /[\u002d\u058a\u05be\u1400\u1806\u2010-\u2015\u2e17\u2e1a\u2e3a-\u2e3b\u2e40\u301c\u3030\u30a0\ufe31-\ufe32\ufe58\ufe63\uff0d]/u;
const quote = /['"`´‘’‚‛“”„‟‹›«»]/u;
const separatorWords = new Set(["and", "и", "then", "потом"] as const);
const isLetter = (v?: string) => v !== undefined && /\p{L}/u.test(v);
const isWord = (v?: string) => v !== undefined && /[\p{L}\p{N}_]/u.test(v);
const isWs = (v?: string) => v === undefined || /\s/u.test(v);

const normalizedParts = (input: string): MappedPart[] => {
  const parts: MappedPart[] = [];
  for (let i = 0; i < input.length;) {
    const start = i;
    let cluster = String.fromCodePoint(input.codePointAt(i)!);
    i += cluster.length;
    while (i < input.length) {
      const next = String.fromCodePoint(input.codePointAt(i)!);
      if (!/\p{M}/u.test(next)) break;
      cluster += next;
      i += next.length;
    }
    for (const ch of cluster.normalize("NFKC").toLocaleLowerCase("und").replaceAll("ё", "е")) {
      parts.push({ text: ch, originalStart: start, originalEnd: i });
    }
  }
  return parts;
};

export const normalizeRoutingText = (input: string): NormalizedText => {
  const source = normalizedParts(input);
  const punctBoundaries: Array<{ separator: "," | ";"; originalStart: number; originalEnd: number }> = [];
  const collapsed: MappedPart[] = [];
  const push = (part: MappedPart) => {
    if (/\s/u.test(part.text)) {
      const prev = collapsed.at(-1);
      if (prev?.text === " ") prev.originalEnd = part.originalEnd;
      else if (collapsed.length) collapsed.push({ ...part, text: " " });
    } else collapsed.push(part);
  };

  for (let i = 0; i < source.length; i += 1) {
    const part = source[i], ch = part.text, prev = source[i - 1]?.text, next = source[i + 1]?.text;
    if (ch === "," || ch === ";") {
      punctBoundaries.push({ separator: ch, originalStart: part.originalStart, originalEnd: part.originalEnd });
      push({ ...part, text: " " });
    } else if ((dash.test(ch) && (ch !== "-" || (isLetter(prev) && isLetter(next)))) || quote.test(ch)) {
      push({ ...part, text: " " });
    } else if (/[\p{L}\p{N}_\s]/u.test(ch)) {
      push(part);
    } else {
      const keep = ((ch === "+" || ch === "#") && (isWord(prev) || isWord(next) || prev === ch || next === ch)) ||
        (ch === "." && isWord(next) && (isWord(prev) || isWs(prev))) ||
        (ch === "/" && !isWs(prev) && !isWs(next));
      push({ ...part, text: keep ? ch : " " });
    }
  }
  while (collapsed.at(-1)?.text === " ") collapsed.pop();

  let normalized = "";
  const spans: Array<{ originalStart: number; originalEnd: number }> = [];
  for (const part of collapsed) {
    normalized += part.text;
    for (let k = 0; k < part.text.length; k += 1) spans.push({ originalStart: part.originalStart, originalEnd: part.originalEnd });
  }
  const tokens: NormalizedText["tokens"] = [...normalized.matchAll(/\S+/gu)].map((m) => {
    const start = m.index, end = start + m[0].length, mapped = spans.slice(start, end);
    return {
      value: m[0], normalizedStart: start, normalizedEnd: end,
      originalStart: Math.min(...mapped.map((s) => s.originalStart)),
      originalEnd: Math.max(...mapped.map((s) => s.originalEnd)),
    };
  });

  const boundaries: NormalizedText["boundaries"] = [
    ...punctBoundaries.map((b) => ({ ...b, tokenIndex: tokens.filter(({ originalEnd }) => originalEnd <= b.originalStart).length })),
    ...tokens.flatMap((t, tokenIndex) => separatorWords.has(t.value as "and" | "и" | "then" | "потом")
      ? [{ separator: t.value as "and" | "и" | "then" | "потом", tokenIndex, originalStart: t.originalStart, originalEnd: t.originalEnd }] : []),
  ].sort((a, b) => a.originalStart - b.originalStart || a.originalEnd - b.originalEnd);

  return { original: input, normalized, tokens, boundaries };
};

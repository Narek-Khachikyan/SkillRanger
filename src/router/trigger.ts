import type { TriggerParseResult } from "./types.ts";

const defaultMaxIntentBytes = 64_000;
const aliases = ["@skillranger", "skillranger", "/sr"] as const;
const leadingAliases = ["@skillranger", "/sr"] as const;
const leadingSeparator = /^[\s:,;]+/u;
const terminalPunctuation = /[.!?…,;:]+$/u;

export type TriggerParseInput = { prompt: string; mode: "explicit" | "direct"; maxIntentBytes?: number };

const fenceAt = (line: string, closing?: { marker: "`" | "~"; length: number }) => {
  let offset = 0;
  while (offset < line.length && offset < 3 && line[offset] === " ") offset += 1;
  const marker = line[offset];
  if (marker !== "`" && marker !== "~") return undefined;
  let end = offset;
  while (end < line.length && line[end] === marker) end += 1;
  const length = end - offset;
  if (length < (closing?.length ?? 3) || (closing && marker !== closing.marker)) return undefined;
  if (closing ? /[^ \t\r]/.test(line.slice(end)) : marker === "`" && line.slice(end).includes("`")) return undefined;
  return { marker, length } as const;
};

const isInsideCode = (source: string, position: number) => {
  let fence: { marker: "`" | "~"; length: number } | undefined;
  let inlineLen = 0;
  for (let lineStart = 0; lineStart < position;) {
    const nl = source.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? source.length : nl;
    const candidate = fenceAt(source.slice(lineStart, lineEnd), fence);
    if (fence) { if (candidate) fence = undefined; }
    else if (!inlineLen && candidate) fence = candidate;
    else {
      const scanEnd = Math.min(lineEnd, position);
      for (let i = lineStart; i < scanEnd; i += 1) {
        if (source[i] === "\\" && !inlineLen) { i += 1; continue; }
        if (source[i] !== "`") continue;
        let end = i + 1;
        while (end < scanEnd && source[end] === "`") end += 1;
        const len = end - i;
        inlineLen = !inlineLen ? len : inlineLen === len ? 0 : inlineLen;
        i = end - 1;
      }
    }
    lineStart = lineEnd === source.length ? source.length : lineEnd + 1;
  }
  return fence !== undefined || inlineLen !== 0;
};

const hasTokenBoundary = (source: string, start: number) => {
  if (start === 0) return true;
  let tokenStart = start - 1;
  while (tokenStart >= 0 && !/\s/u.test(source[tokenStart])) tokenStart -= 1;
  const prefix = source.slice(tokenStart + 1, start).toLowerCase();
  if (
    prefix.includes("://") || /(?:^|[([{<"'])(?:https?|ftp|file|mailto|wss?):/u.test(prefix) ||
    prefix.includes("www.") || prefix.includes("/") || prefix.includes("\\") || prefix.includes("@") ||
    /(?:^|[([{<"'])(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/#?].*)?$/u.test(prefix)
  ) return false;
  const prev = source[start - 1];
  return /\s/u.test(prev) || (!/[./\\_@-]/u.test(prev) && /\p{P}/u.test(prev));
};

const explicitTrigger = (source: string) => {
  const trimmed = source.replace(terminalPunctuation, "");
  const lower = trimmed.toLowerCase();
  for (const alias of aliases) {
    if (!lower.endsWith(alias)) continue;
    const start = trimmed.length - alias.length;
    if (hasTokenBoundary(trimmed, start) && !isInsideCode(trimmed, start)) return { alias, intent: trimmed.slice(0, start) };
  }
  return undefined;
};

const leadingTrigger = (source: string) => {
  const lower = source.toLowerCase();
  const start = source.length - source.trimStart().length;
  for (const alias of leadingAliases) {
    if (!lower.startsWith(alias, start)) continue;
    const end = start + alias.length;
    if (end === source.length) return { alias, intent: "" };
    const sep = leadingSeparator.exec(source.slice(end));
    if (sep) return { alias, intent: source.slice(end + sep[0].length) };
  }
  return undefined;
};

export const parseTrigger = ({ prompt, mode, maxIntentBytes = defaultMaxIntentBytes }: TriggerParseInput): TriggerParseResult => {
  if (Buffer.byteLength(prompt, "utf8") > maxIntentBytes) return { activated: false, mode, originalPrompt: prompt, reason: "intent-too-large" };
  const normalizedPrompt = prompt.normalize("NFKC").trimEnd();
  if (mode === "direct") {
    const normalizedIntent = normalizedPrompt.trimStart();
    return normalizedIntent
      ? { activated: true, mode, originalPrompt: prompt, normalizedIntent }
      : { activated: false, mode, originalPrompt: prompt, reason: "empty-intent" };
  }
  const match = explicitTrigger(normalizedPrompt) ?? leadingTrigger(normalizedPrompt);
  if (!match) return { activated: false, mode, originalPrompt: prompt, reason: "trigger-required" };
  const normalizedIntent = match.intent.trim();
  return normalizedIntent
    ? { activated: true, mode, trigger: match.alias, originalPrompt: prompt, normalizedIntent }
    : { activated: false, mode, originalPrompt: prompt, reason: "empty-intent" };
};

import { readFile } from "node:fs/promises";
import path from "node:path";
import type { VerificationFinding } from "../../../runtime/types.ts";
import { makeFinding } from "./validate-utils.ts";

type SourceInput = { path: string; content: string };
type SourceRange = { start: number; end: number };
type ScanFailure = SourceRange & { reason: string };
type ParsedTemplate = SourceRange & { segments: string[]; expressions: string[]; expressionRanges: SourceRange[]; nested: ParsedTemplate[] };
type BalancedScan = { end: number; nested: ParsedTemplate[]; failure?: undefined } | { failure: ScanFailure };
type LexicalValue = SourceRange & { kind: "comment" | "value"; type: "comment" | "quoted" | "template" | "regex"; template?: ParsedTemplate; failure?: undefined };
type LexicalScope = SourceRange & { id: number; parent?: number; depth: number };
type LocalValue = SourceRange & { assignedAt: number; kind: "declaration" | "assignment" };
type LocalBinding = { name: string; scope: number; depth: number; visibility?: SourceRange; values: LocalValue[] };
type ClassValueRange = SourceRange & { kind: "expression" | "arguments" };

const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const utilityPrefix = "(?:bg|text|border|ring|fill|stroke|grid-cols|col-span|row-span|flex|gap|space-[xy]|[mp][trblxy]?|z|translate-[xy]|scale|rotate|opacity)";
const dynamicUtilityToken = new RegExp(`(?:^|:)${utilityPrefix}-\\S*__DYNAMIC__`, "i");
const completeStaticUtilityToken = new RegExp(`^(?:[^\\s:]+:)*${utilityPrefix}-[^\\s"'\\\`{}$+]+$`, "i");
const controlHeadKw = new Set(["if", "while", "for", "with", "switch", "catch"]);
const regexPrefixKw = new Set(["else", "do", "return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of", "yield", "await"]);
const regexPrefixPunct = new Set(["{", "[", ";", ",", "?", ":", "=", "+", "-", "*", "%", "&", "|", "^", "!", "~", "<", ">", "/"]);
const valueSuffixPunct = new Set(["}", "]", "."]);
const identifierKw = new Set(["const", "let", "var", "return", "true", "false", "null", "undefined", "new", "typeof", "void", "await", "yield"]);
const classHelperRe = "(?:cn|clsx|classnames|classNames|twMerge|twJoin|cva)";

const finding = (code: string, severity: VerificationFinding["severity"], gate: VerificationFinding["gate"], message: string, evidence: string[], remediation: string) =>
  makeFinding("frontend.source-validator", code, severity, gate, message, remediation, evidence, `${code}:${evidence[0] ?? "source"}`, evidence[0]);
const sourceEvidence = (source: SourceInput, index: number, snippet: string) =>
  `${source.path}:${source.content.slice(0, index).split("\n").length} ${snippet.trim()}`;
const skipWs = (str: string, i: number, limit = str.length) => { while (i < limit && /\s/.test(str[i] ?? "")) i += 1; return i; };
const skipWsBack = (str: string, i: number, min = 0) => { while (i >= min && /\s/.test(str[i])) i -= 1; return i; };
const readWordEnd = (str: string, i: number, re: RegExp) => { let e = i + 1; while (re.test(str[e] ?? "")) e += 1; return e; };
const stepDelim = (delims: string[], ch: string) => {
  if (PAIRS[ch]) { delims.push(PAIRS[ch]); return true; }
  if (delims.at(-1) === ch) { delims.pop(); return true; }
  return false;
};

const staticConditionalClasses = (expr: string) => {
  const m = /^\s*[^?]+\?\s*(["'])(.*?)\1\s*:\s*(["'])(.*?)\3\s*$/s.exec(expr);
  return Boolean(m && [m[2], m[4]].every((b) => { const t = b.trim().split(/\s+/).filter(Boolean); return t.length > 0 && t.every((tok) => completeStaticUtilityToken.test(tok)); }));
};

const quotedEnd = (content: string, start: number, quote: "\"" | "'") => {
  for (let i = start + 1; i < content.length; i += 1) {
    if (content[i] === "\\") i += 1;
    else if (content[i] === quote) return i + 1;
  }
  return undefined;
};

const commentEnd = (content: string, start: number) => {
  if (content[start + 1] === "/") { const nl = content.indexOf("\n", start + 2); return nl === -1 ? content.length : nl; }
  if (content[start + 1] === "*") { const c = content.indexOf("*/", start + 2); return c === -1 ? undefined : c + 2; }
  return undefined;
};

const regexLiteralEnd = (content: string, start: number) => {
  let inClass = false;
  for (let i = start + 1; i < content.length; i += 1) {
    const ch = content[i];
    if (ch === "\n" || ch === "\r") return undefined;
    if (ch === "\\") { i += 1; continue; }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) { i += 1; while (/[a-z]/i.test(content[i] ?? "")) i += 1; return i; }
  }
  return undefined;
};

const scanFailure = (content: string, start: number, reason: string): ScanFailure => {
  const nl = content.indexOf("\n", start);
  return { start, end: nl === -1 ? content.length : nl, reason };
};

function lexicalItemAt(content: string, i: number, regexAllowed: boolean): LexicalValue | { failure: ScanFailure } | undefined {
  const ch = content[i];
  if (ch === "\"" || ch === "'") {
    const end = quotedEnd(content, i, ch);
    return end === undefined ? { failure: scanFailure(content, i, "unterminated string") } : { start: i, end, kind: "value", type: "quoted" };
  }
  if (ch === "`") {
    const t = parseTemplateAt(content, i);
    return t ? { start: i, end: t.end, kind: "value", type: "template", template: t } : { failure: scanFailure(content, i, "unparseable template") };
  }
  if (ch !== "/") return undefined;
  if (content[i + 1] === "/" || content[i + 1] === "*") {
    const end = commentEnd(content, i);
    return end === undefined ? { failure: scanFailure(content, i, "unterminated comment") } : { start: i, end, kind: "comment", type: "comment" };
  }
  if (!regexAllowed) return undefined;
  const end = regexLiteralEnd(content, i);
  return end === undefined ? { failure: scanFailure(content, i, "unterminated regular expression") } : { start: i, end, kind: "value", type: "regex" };
}

const scanLexicalRange = (
  content: string, start: number, end: number,
  options: { initialParenthesisControls?: boolean[]; onLexical?: (item: LexicalValue) => void; onCode?: (index: number, ch: string) => boolean } = {},
) => {
  const parenControls = [...(options.initialParenthesisControls ?? [])];
  let i = start, regexAllowed = true, pendingCtrl = false;
  while (i < end) {
    const lex = lexicalItemAt(content, i, regexAllowed);
    if (lex?.failure) return { failure: lex.failure };
    if (lex) { options.onLexical?.(lex); if (lex.kind === "value") { regexAllowed = false; pendingCtrl = false; } i = lex.end; continue; }
    const ch = content[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      const wordEnd = readWordEnd(content, i, /[A-Za-z0-9_$]/);
      const kw = content.slice(i, wordEnd);
      pendingCtrl = controlHeadKw.has(kw);
      regexAllowed = pendingCtrl || regexPrefixKw.has(kw);
      i = wordEnd; continue;
    }
    if (/[0-9]/.test(ch)) { i = readWordEnd(content, i, /[A-Za-z0-9_.]/); pendingCtrl = false; regexAllowed = false; continue; }
    if ((ch === "+" || ch === "-") && content[i + 1] === ch) { pendingCtrl = false; i += 2; continue; }
    if (ch === "(" || ch === ")") {
      if (ch === "(") { parenControls.push(pendingCtrl); regexAllowed = true; } else regexAllowed = parenControls.pop() ?? false;
      pendingCtrl = false;
      if (options.onCode?.(i, ch)) return { stoppedAt: i };
      i += 1; continue;
    }
    if (ch === "\\") return { failure: scanFailure(content, i, "unexpected escape outside lexical value") };
    pendingCtrl = false;
    if (regexPrefixPunct.has(ch)) regexAllowed = true;
    else if (valueSuffixPunct.has(ch)) regexAllowed = false;
    if (options.onCode?.(i, ch)) return { stoppedAt: i };
    i += 1;
  }
  return {};
};

function scanBalancedDelimiter(content: string, start: number, open: string, close: string): BalancedScan {
  const nested: ParsedTemplate[] = [];
  let depth = 1;
  const scanned = scanLexicalRange(content, start + 1, content.length, {
    initialParenthesisControls: open === "(" ? [false] : [],
    onLexical: (l) => { if (l.template) nested.push(l.template); },
    onCode: (_i, ch) => { if (ch === open) depth += 1; else if (ch === close) depth -= 1; return depth === 0; },
  });
  if (scanned.failure) return { failure: scanned.failure };
  return scanned.stoppedAt !== undefined ? { end: scanned.stoppedAt, nested } : { failure: scanFailure(content, start, `unterminated ${open}${close} expression`) };
}

function parseTemplateAt(content: string, start: number): ParsedTemplate | undefined {
  const segments: string[] = [], expressions: string[] = [], expressionRanges: SourceRange[] = [], nested: ParsedTemplate[] = [];
  let segStart = start + 1;
  for (let i = segStart; i < content.length; i += 1) {
    if (content[i] === "\\") { i += 1; continue; }
    if (content[i] === "`") { segments.push(content.slice(segStart, i)); return { start, end: i + 1, segments, expressions, expressionRanges, nested }; }
    if (content[i] !== "$" || content[i + 1] !== "{") continue;
    segments.push(content.slice(segStart, i));
    const exprStart = i + 2;
    const scanned = scanBalancedDelimiter(content, exprStart - 1, "{", "}");
    if (scanned.failure) return undefined;
    expressions.push(content.slice(exprStart, scanned.end));
    expressionRanges.push({ start: exprStart, end: scanned.end });
    nested.push(...scanned.nested);
    i = scanned.end; segStart = i + 1;
  }
  return undefined;
}

const parsedTemplates = (content: string) => {
  const templates: ParsedTemplate[] = [];
  const append = (t: ParsedTemplate) => { templates.push(t); t.nested.forEach(append); };
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === "`") { const t = parseTemplateAt(content, i); if (t) { append(t); i = t.end - 1; } }
  }
  return templates;
};

const opaqueLexicalRanges = (content: string) => {
  const ranges: SourceRange[] = [];
  const scan = (start: number, end: number) => scanLexicalRange(content, start, end, {
    onLexical: (lex) => {
      if (!lex.template) { ranges.push({ start: lex.start, end: lex.end }); return; }
      let q = lex.template.start;
      for (const e of lex.template.expressionRanges) { ranges.push({ start: q, end: e.start }); scan(e.start, e.end); q = e.end; }
      ranges.push({ start: q, end: lex.template.end });
    },
  });
  scan(0, content.length);
  return ranges;
};

const lexicalCode = (content: string, opaque: SourceRange[]) =>
  [...content].map((ch, i) => opaque.some(({ start, end }) => i >= start && i < end) ? " " : ch).join("");

const lexicalScopes = (code: string) => {
  const scopes: LexicalScope[] = [{ id: 0, start: 0, end: code.length, depth: 0 }];
  const stack = [0];
  for (let i = 0; i < code.length; i += 1) {
    if (code[i] === "{") {
      const parent = stack.at(-1) ?? 0;
      const scope = { id: scopes.length, parent, start: i, end: code.length, depth: scopes[parent].depth + 1 };
      scopes.push(scope); stack.push(scope.id);
    } else if (code[i] === "}" && stack.length > 1) scopes[stack.pop() as number].end = i + 1;
  }
  return scopes;
};

const scopeAt = (index: number, scopes: LexicalScope[]) =>
  scopes.reduce((sel, s) => index > s.start && index < s.end && s.depth > sel.depth ? s : sel, scopes[0]);

const initializerEnd = (code: string, start: number) => {
  const delims: string[] = [];
  for (let i = start; i < code.length; i += 1) {
    const ch = code[i];
    if (stepDelim(delims, ch)) continue;
    if (delims.length === 0 && (ch === ";" || ch === ",")) return i;
    if (delims.length === 0 && (ch === "\n" || ch === "\r") && !/(?:[?:,+*/%&|^=!<>-]|=>)$/.test(code.slice(start, i).trimEnd())) return i;
  }
  return code.length;
};

const isAncestorScope = (candidate: number, origin: number, scopes: LexicalScope[]) => {
  for (let s: LexicalScope | undefined = scopes[origin]; s; s = s.parent === undefined ? undefined : scopes[s.parent]) if (s.id === candidate) return true;
  return false;
};

const visibleBindings = (bindings: Map<string, LocalBinding[]>, name: string, origin: number, scopes: LexicalScope[]) => {
  const originScope = scopeAt(origin, scopes);
  const candidates = (bindings.get(name) ?? [])
    .filter((b) => b.visibility ? origin >= b.visibility.start && origin < b.visibility.end : isAncestorScope(b.scope, originScope.id, scopes))
    .sort((a, b) => b.depth - a.depth);
  return candidates.length === 0 ? [] : candidates.filter((c) => c.depth === candidates[0].depth);
};

const localBindings = (content: string, code: string, scopes: LexicalScope[]) => {
  const bindings = new Map<string, LocalBinding[]>();
  const declOps = new Set<number>();
  const loopBodies = new Map<number, number>();
  const addBinding = (b: LocalBinding) => bindings.set(b.name, [...(bindings.get(b.name) ?? []), b]);
  const addParams = (start: number, end: number, bodyStart: number, bodyEnd?: number) => {
    const bodyScope = scopeAt(bodyStart, scopes);
    const braced = code[bodyStart - 1] === "{";
    let offset = 0;
    for (const raw of code.slice(start, end).split(",")) {
      const parsed = /^\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:=([\s\S]*))?$/.exec(raw);
      if (parsed) {
        const b: LocalBinding = {
          name: parsed[1], scope: bodyScope.id, depth: braced ? bodyScope.depth : bodyScope.depth + 1,
          ...(bodyEnd === undefined ? {} : { visibility: { start: bodyStart, end: bodyEnd } }), values: [],
        };
        const eq = raw.indexOf("=");
        if (eq !== -1) {
          const op = start + offset + eq, vStart = skipWs(content, op + 1), vEnd = skipWsBack(content, start + offset + raw.length - 1, vStart) + 1;
          b.values.push({ start: vStart, end: vEnd, assignedAt: op, kind: "declaration" });
        }
        addBinding(b);
      }
      offset += raw.length + 1;
    }
  };
  const addArrow = (pStart: number, pEnd: number, bodyPos: number) => {
    const body = skipWs(code, bodyPos);
    if (code[body] === "{") addParams(pStart, pEnd, body + 1);
    else addParams(pStart, pEnd, body, initializerEnd(code, body));
  };

  for (const m of code.matchAll(/\bfor\s*\(/g)) {
    const open = (m.index ?? 0) + m[0].lastIndexOf("("), scanned = scanBalancedDelimiter(content, open, "(", ")");
    const body = scanned.failure ? -1 : skipWs(code, scanned.end + 1);
    if (!scanned.failure && code[body] === "{") {
      for (const d of code.slice(open + 1, scanned.end).matchAll(/\b(?:const|let)\s+[A-Za-z_$][A-Za-z0-9_$]*\b/g)) loopBodies.set(open + 1 + (d.index ?? 0), body + 1);
    }
  }
  for (const m of code.matchAll(/\b(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    const sIdx = m.index ?? 0, cursor = skipWs(code, sIdx + m[0].length), scope = scopeAt(loopBodies.get(sIdx) ?? sIdx, scopes);
    const b: LocalBinding = { name: m[1], scope: scope.id, depth: scope.depth, values: [] };
    if (code[cursor] === "=" && code[cursor + 1] !== "=" && code[cursor + 1] !== ">") {
      declOps.add(cursor);
      const vStart = skipWs(content, cursor + 1), vEnd = initializerEnd(code, vStart);
      if (content.slice(vStart, vEnd).trim() !== "") b.values.push({ start: vStart, end: vEnd, assignedAt: cursor, kind: "declaration" });
    }
    addBinding(b);
  }
  for (const m of code.matchAll(/\bfunction(?:\s+[A-Za-z_$][A-Za-z0-9_$]*)?\s*\(/g)) {
    const open = (m.index ?? 0) + m[0].lastIndexOf("("), scanned = scanBalancedDelimiter(content, open, "(", ")");
    const body = scanned.failure ? -1 : skipWs(code, scanned.end + 1);
    if (!scanned.failure && code[body] === "{") addParams(open + 1, scanned.end, body + 1);
  }
  for (const m of code.matchAll(/\(/g)) {
    const open = m.index ?? 0, scanned = scanBalancedDelimiter(content, open, "(", ")");
    if (!scanned.failure) {
      const arrow = skipWs(code, scanned.end + 1);
      if (code.slice(arrow, arrow + 2) === "=>") addArrow(open + 1, scanned.end, arrow + 2);
    }
  }
  for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=>/g)) {
    const pStart = (m.index ?? 0) + m[0].indexOf(m[1]);
    addArrow(pStart, pStart + m[1].length, (m.index ?? 0) + m[0].length);
  }
  for (const m of code.matchAll(/\bcatch\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*\{/g)) {
    const pStart = (m.index ?? 0) + m[0].indexOf(m[1]);
    addParams(pStart, pStart + m[1].length, (m.index ?? 0) + m[0].lastIndexOf("{") + 1);
  }
  for (const m of code.matchAll(/\b([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g)) {
    const target = m.index ?? 0, op = target + m[0].lastIndexOf("=");
    if (code[skipWsBack(code, target - 1)] === "." || declOps.has(op) || /[=!<>]/.test(code[op - 1] ?? "") || /[=>]/.test(code[op + 1] ?? "")) continue;
    const nearest = visibleBindings(bindings, m[1], target, scopes);
    if (nearest.length !== 1) continue;
    const vStart = skipWs(content, op + 1), vEnd = initializerEnd(code, vStart);
    if (content.slice(vStart, vEnd).trim() !== "") nearest[0].values.push({ start: vStart, end: vEnd, assignedAt: op, kind: "assignment" });
  }
  return bindings;
};

const trimmedRange = (code: string, r: SourceRange): SourceRange => {
  const start = skipWs(code, r.start, r.end);
  return { start, end: skipWsBack(code, r.end - 1, start) + 1 };
};

const topLevelSegments = (code: string, range: SourceRange, sep: string) => {
  const segments: SourceRange[] = [], delims: string[] = [];
  let start = range.start;
  for (let i = range.start; i < range.end; i += 1) {
    if (!stepDelim(delims, code[i]) && delims.length === 0 && code[i] === sep) { segments.push({ start, end: i }); start = i + 1; }
  }
  segments.push({ start, end: range.end });
  return segments;
};

const conditionalBranches = (code: string, range: SourceRange) => {
  const delims: string[] = [];
  let question: number | undefined, nested = 0;
  for (let i = range.start; i < range.end; i += 1) {
    const ch = code[i];
    if (stepDelim(delims, ch) || delims.length > 0) continue;
    if (ch === "?" && code[i + 1] !== "?" && code[i - 1] !== "?") { if (question === undefined) question = i; else nested += 1; }
    else if (ch === ":" && question !== undefined) { if (nested > 0) nested -= 1; else return [{ start: question + 1, end: i }, { start: i + 1, end: range.end }]; }
  }
  return undefined;
};

const referencedIdentifiers = (content: string, code: string, input: ClassValueRange) => {
  const ids: string[] = [];
  const visit = (raw: SourceRange, kind: ClassValueRange["kind"] = "expression") => {
    let range = trimmedRange(code, raw);
    if (range.start >= range.end) return;
    if (kind === "arguments") { topLevelSegments(code, range, ",").forEach((s) => visit(s)); return; }
    while (code[range.start] === "(") {
      const scanned = scanBalancedDelimiter(content, range.start, "(", ")");
      if (scanned.failure || scanned.end !== range.end - 1) break;
      range = trimmedRange(code, { start: range.start + 1, end: range.end - 1 });
    }
    const branches = conditionalBranches(code, range);
    if (branches) { branches.forEach((b) => visit(b)); return; }
    const call = new RegExp(`^${classHelperRe}\\s*\\(`).exec(code.slice(range.start, range.end));
    if (call) {
      const open = range.start + call[0].lastIndexOf("("), scanned = scanBalancedDelimiter(content, open, "(", ")");
      if (!scanned.failure && scanned.end === range.end - 1) { visit({ start: open + 1, end: scanned.end }, "arguments"); return; }
    }
    for (let i = range.start; i < range.end; i += 1) {
      if (!/[A-Za-z_$]/.test(code[i])) continue;
      const end = readWordEnd(code, i, /[A-Za-z0-9_$]/), name = content.slice(i, end);
      if (code[skipWsBack(code, i - 1, range.start)] !== "." && !identifierKw.has(name)) ids.push(name);
      i = end - 1;
    }
  };
  visit(input, input.kind);
  return ids;
};

const relevantClassExpressionRanges = (content: string) => {
  const seeds: ClassValueRange[] = [], failures: ScanFailure[] = [];
  const code = lexicalCode(content, opaqueLexicalRanges(content));
  for (const m of code.matchAll(/\b(?:className|class)\s*=/g)) {
    const start = skipWs(content, (m.index ?? 0) + m[0].length);
    if (content[start] === "{") {
      const s = scanBalancedDelimiter(content, start, "{", "}");
      if (s.failure) failures.push(s.failure); else seeds.push({ start: start + 1, end: s.end, kind: "expression" });
    }
  }
  for (const m of code.matchAll(new RegExp(`\\b${classHelperRe}\\s*\\(`, "g"))) {
    const open = (m.index ?? 0) + m[0].lastIndexOf("("), s = scanBalancedDelimiter(content, open, "(", ")");
    if (s.failure) failures.push(s.failure); else seeds.push({ start: open + 1, end: s.end, kind: "arguments" });
  }
  const scopes = lexicalScopes(code), bindings = localBindings(content, code, scopes);
  const ranges: SourceRange[] = [...seeds], states = new Map<number, "visiting" | "done">();
  const resolve = (name: string, origin: SourceRange) => {
    const candidates = visibleBindings(bindings, name, origin.start, scopes);
    if (candidates.length === 0) return;
    if (candidates.length !== 1) { failures.push({ ...origin, reason: `ambiguous class value ${name}` }); return; }
    const b = candidates[0];
    const value = b.values.filter((v) => v.kind === "assignment" && v.assignedAt < origin.start).sort((a, c) => c.assignedAt - a.assignedAt)[0]
      ?? b.values.find((v) => v.kind === "declaration");
    if (!value || states.get(value.start) === "done") return;
    if (states.get(value.start) === "visiting") { failures.push({ ...origin, reason: `cyclic class value ${name}` }); return; }
    states.set(value.start, "visiting");
    ranges.push(value);
    for (const ref of referencedIdentifiers(content, code, { ...value, kind: "expression" })) resolve(ref, value);
    states.set(value.start, "done");
  };
  for (const seed of seeds) for (const ref of referencedIdentifiers(content, code, seed)) resolve(ref, seed);
  return { ranges, failures };
};

const concatenationOperand = (content: string, start: number, end: number): { end: number; value?: string } | undefined => {
  let i = skipWs(content, start, end);
  if (content[i] === "\"" || content[i] === "'") {
    const litEnd = quotedEnd(content, i, content[i] as "\"" | "'");
    return litEnd === undefined || litEnd > end ? undefined : { end: litEnd, value: content.slice(i + 1, litEnd - 1) };
  }
  const opStart = i, delims: string[] = [];
  while (i < end) {
    const ch = content[i];
    if (ch === "\"" || ch === "'") { const e = quotedEnd(content, i, ch); if (e === undefined || e > end) return undefined; i = e; continue; }
    if (ch === "`") { const t = parseTemplateAt(content, i); if (!t || t.end > end) return undefined; i = t.end; continue; }
    if (!stepDelim(delims, ch) && delims.length === 0 && (ch === "," || ch === ";" || ch === "+")) break;
    i += 1;
  }
  return content.slice(opStart, i).trim() === "" ? undefined : { end: i };
};

const dynamicConcatenations = (content: string, ranges: SourceRange[]) => {
  const matches: Array<{ index: number; value: string }> = [], matchedStarts = new Set<number>();
  for (const range of ranges) {
    for (let start = range.start; start < range.end; start += 1) {
      if ((content[start] !== "\"" && content[start] !== "'") || matchedStarts.has(start)) continue;
      let op = concatenationOperand(content, start, range.end);
      if (!op?.value) continue;
      let combined = op.value, cursor = op.end, dynamic = false, ops = 0;
      while (cursor < range.end) {
        cursor = skipWs(content, cursor, range.end);
        if (content[cursor] !== "+" || content[cursor + 1] === "+") break;
        ops += 1;
        op = concatenationOperand(content, cursor + 1, range.end);
        if (!op) break;
        if (op.value === undefined) { combined += "__DYNAMIC__"; dynamic = true; } else combined += op.value;
        cursor = op.end;
      }
      if (ops > 0 && dynamic && combined.split(/\s+/).some((tok) => dynamicUtilityToken.test(tok))) {
        matchedStarts.add(start);
        matches.push({ index: start, value: content.slice(start, cursor) });
      }
    }
  }
  return matches;
};

const dynamicTailwindFindings = (source: SourceInput) => {
  const findings: VerificationFinding[] = [], analysis = relevantClassExpressionRanges(source.content);
  const dynamicMsg = "Dynamic Tailwind utility construction may be absent from generated CSS.";
  const dynamicRem = "Map variants to complete static utility strings that Tailwind can detect.";
  for (const f of analysis.failures) findings.push(finding("tailwind-dynamic-class", "high", "hard", "A class-relevant expression could not be parsed safely.", [sourceEvidence(source, f.start, source.content.slice(f.start, f.end))], "Use complete static utility strings or simplify the class expression so it can be verified."));
  for (const t of parsedTemplates(source.content)) {
    if (!analysis.ranges.some(({ start, end }) => t.start >= start && t.end <= end)) continue;
    const unsafe = t.expressions.some((expr, i) => {
      const left = t.segments[i].match(/\S*$/)?.[0] ?? "", right = t.segments[i + 1].match(/^\S*/)?.[0] ?? "";
      return left === "" && right === "" ? !staticConditionalClasses(expr) : dynamicUtilityToken.test(`${left}__DYNAMIC__${right}`);
    });
    if (unsafe) findings.push(finding("tailwind-dynamic-class", "high", "hard", dynamicMsg, [sourceEvidence(source, t.start, source.content.slice(t.start, t.end))], dynamicRem));
  }
  for (const m of dynamicConcatenations(source.content, analysis.ranges)) findings.push(finding("tailwind-dynamic-class", "high", "hard", dynamicMsg, [sourceEvidence(source, m.index, m.value)], dynamicRem));
  return findings;
};

const utilityGroups: Array<[string, RegExp]> = [
  ["display", /^(?:block|inline|inline-block|flex|inline-flex|grid|hidden)$/],
  ["position", /^(?:static|fixed|absolute|relative|sticky)$/],
  ["width", /^(?:w|min-w|max-w)-/],
  ["height", /^(?:h|min-h|max-h)-/],
];
const rawColorRe = /(?:#[0-9a-fA-F]{3,8}|(?:bg|text|border|ring)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3})/g;
const genericPatterns: Array<[string, RegExp, string]> = [
  ["generic-gradient-blob", /(?:gradient|blur-3xl|rounded-full)[^\n]{0,80}(?:absolute|opacity-\d+)/gi, "Decorative gradient/blob treatment needs product justification."],
  ["generic-testimonial-copy", /(?:what our customers say|trusted by thousands|loved by teams|testimonial)/gi, "Testimonial-style copy must come from supplied product evidence."],
  ["generic-fake-metric", /(?:\+\d+%|\d+x faster|10,?000\+ users|99\.9% uptime)/gi, "Metric-like copy must be supplied or explicitly synthetic."],
];

const conflictingUtilityFindings = (source: SourceInput) => {
  const findings: VerificationFinding[] = [];
  for (const m of source.content.matchAll(/(?:className|class)\s*=\s*["'`]([^"'`]+)["'`]/g)) {
    const classes = m[1].split(/\s+/).filter(Boolean);
    for (const [group, pattern] of utilityGroups) {
      const byVariant = new Map<string, string[]>();
      for (const u of classes) {
        const segs = u.split(":");
        if (pattern.test(segs.at(-1) ?? u)) { const v = segs.slice(0, -1).join(":"); byVariant.set(v, [...(byVariant.get(v) ?? []), u]); }
      }
      for (const us of byVariant.values()) if (us.length >= 2) findings.push(finding("tailwind-conflicting-utilities", "medium", "soft", `Potential conflicting ${group} utilities occur in one static class list.`, [sourceEvidence(source, m.index ?? 0, us.join(" "))], "Remove the unintended utility or make the state/breakpoint precedence explicit."));
    }
  }
  return findings;
};

export const validateFrontendSources = (sources: SourceInput[], options: { semanticTokensPresent?: boolean } = {}) =>
  sources.flatMap((source) => [
    ...dynamicTailwindFindings(source),
    ...conflictingUtilityFindings(source),
    ...(options.semanticTokensPresent ? [...source.content.matchAll(rawColorRe)].map((m) => finding("design-system-raw-color", "medium", "soft", "A raw color bypasses an available semantic token system.", [sourceEvidence(source, m.index ?? 0, m[0])], "Use the local semantic color role or document why this product-specific value is intentionally local.")) : []),
    ...genericPatterns.flatMap(([code, pattern, message]) => [...source.content.matchAll(pattern)].map((m) => finding(code, "medium", "soft", message, [sourceEvidence(source, m.index ?? 0, m[0])], "Remove the generic element or tie it to observed product content, state, or workflow evidence."))),
  ]);

export const validateFrontendSourceFiles = async (filePaths: string[], options: { projectRoot?: string; semanticTokensPresent?: boolean } = {}) => {
  const projectRoot = path.resolve(options.projectRoot ?? ".");
  const sources = await Promise.all(filePaths.map(async (filePath) => {
    const resolved = path.resolve(projectRoot, filePath);
    if (resolved !== projectRoot && !resolved.startsWith(`${projectRoot}${path.sep}`)) throw new Error(`Source path escapes project root: ${filePath}`);
    return { path: path.relative(projectRoot, resolved) || path.basename(resolved), content: await readFile(resolved, "utf8") };
  }));
  return validateFrontendSources(sources, options);
};

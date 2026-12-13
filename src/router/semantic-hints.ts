import { createHash } from "node:crypto";
import type { RoutingContext } from "./context.ts";
import { canonicalizeJson, routerRecordDigest } from "./store.ts";
import type { SemanticHint } from "./types.ts";
import type { MatchedRoutingSignal } from "./vocabulary/match.ts";
import { normalizeRoutingText, type NormalizedText } from "./vocabulary/normalize.ts";
import { isCanonicalId } from "./canonical.ts";
import type { OwnerCanonicalAllowlists, RoutingSignalKind } from "./vocabulary/types.ts";

export type SemanticHintProjection = { kind: SemanticHint["kind"]; id: string; confidence: number; evidenceDigest: string };
export type SemanticHintValidationResult = { issues: string[]; signals: MatchedRoutingSignal[]; digest: string };

const kinds = new Set<SemanticHint["kind"]>(["domain", "action", "artifact", "intent", "technology", "quality"]);
const ROOT_KEYS = new Set(["schemaVersion", "signals"]);
const SIGNAL_KEYS = new Set(["kind", "id", "evidenceText", "confidence"]);
const ALLOWLIST_FIELD: Record<SemanticHint["kind"], keyof OwnerCanonicalAllowlists> = {
  domain: "domainIds", action: "actionIds", artifact: "artifactIds",
  intent: "intentIds", technology: "technologyIds", quality: "qualityIds",
};

const round = (v: number) => Math.round(v * 1_000) / 1_000;
const evidenceDigest = (v: string) => `sha256:${createHash("sha256").update(v).digest("hex")}`;
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isJsonValue = (v: unknown, seen = new WeakSet<object>()): boolean => {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "object" || seen.has(v)) return false;
  seen.add(v);
  const ok = Array.isArray(v)
    ? v.every((e) => isJsonValue(e, seen))
    : Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every((e) => isJsonValue(e, seen));
  seen.delete(v);
  return ok;
};

const ownersFor = (context: RoutingContext, kind: SemanticHint["kind"], id: string) => [...context.ownerAllowlists]
  .filter(([, owner]) => owner[ALLOWLIST_FIELD[kind]].has(id as never))
  .map(([k]) => k === "core:core" ? "core" : k.slice(7))
  .sort();

const originalSpan = (text: NormalizedText, start: number, end: number) => {
  const covered = text.tokens.filter((t) => t.normalizedStart < end && t.normalizedEnd > start);
  return covered.length
    ? { originalStart: Math.min(...covered.map((t) => t.originalStart)), originalEnd: Math.max(...covered.map((t) => t.originalEnd)) }
    : { originalStart: 0, originalEnd: 0 };
};

export const validateSemanticHints = (input: { semanticHints: unknown; prompt: string; context: RoutingContext }): SemanticHintValidationResult => {
  const issues: string[] = [];
  const empty = { issues, signals: [], digest: routerRecordDigest([]) };
  if (input.semanticHints === undefined) return empty;
  if (!isJsonValue(input.semanticHints)) return { ...empty, issues: ["semanticHints must be a structural JSON value"] };
  let byteLength = 0;
  try { byteLength = Buffer.byteLength(canonicalizeJson(input.semanticHints), "utf8"); }
  catch { return { ...empty, issues: ["semanticHints must be a structural JSON value"] }; }
  if (byteLength > 16_384) issues.push("semanticHints exceeds 16384 UTF-8 bytes");
  if (!isRecord(input.semanticHints)) return { ...empty, issues: [...issues, "semanticHints must be an object"] };
  const root = input.semanticHints;
  for (const k of Object.keys(root)) if (!ROOT_KEYS.has(k)) issues.push(`semanticHints.${k} is an unknown property`);
  if (root.schemaVersion !== "semantic-hints/1.0") issues.push("semanticHints.schemaVersion is invalid");
  if (!Array.isArray(root.signals)) return { ...empty, issues: [...issues, "semanticHints.signals must be an array"] };
  if (root.signals.length > 32) issues.push("semanticHints.signals exceeds 32 items");

  const prompt = normalizeRoutingText(input.prompt);
  const validated: Array<SemanticHint & { normalizedEvidence: string; ownerIds: string[]; start: number; end: number }> = [];
  for (const [i, raw] of root.signals.entries()) {
    const at = `semanticHints.signals[${i}]`;
    if (!isRecord(raw)) { issues.push(`${at} must be an object`); continue; }
    for (const k of Object.keys(raw)) if (!SIGNAL_KEYS.has(k)) issues.push(`${at}.${k} is an unknown property`);
    const validKind = kinds.has(raw.kind as SemanticHint["kind"]);
    const validId = typeof raw.id === "string" && isCanonicalId(raw.id);
    const validEvidence = typeof raw.evidenceText === "string" && raw.evidenceText.trim() !== "";
    const validConf = typeof raw.confidence === "number" && Number.isFinite(raw.confidence);
    if (!validKind) issues.push(`${at}.kind is invalid`);
    if (!validId) issues.push(`${at}.id is invalid`);
    if (!validEvidence) issues.push(`${at}.evidenceText must be non-empty`);
    else if (Buffer.byteLength(raw.evidenceText as string, "utf8") > 256) issues.push(`${at}.evidenceText exceeds 256 UTF-8 bytes`);
    if (!validConf || (raw.confidence as number) < 0.5 || (raw.confidence as number) > 1) issues.push(`${at}.confidence must be between 0.5 and 1.0`);
    if (!validKind || !validId || !validEvidence || !validConf) continue;

    const kind = raw.kind as SemanticHint["kind"];
    const ownerIds = ownersFor(input.context, kind, raw.id as string);
    if (!ownerIds.length) { issues.push(`${at}.id is not owner-scoped canonical metadata`); continue; }
    const normalizedEvidence = normalizeRoutingText(raw.evidenceText as string).normalized;
    const start = prompt.normalized.indexOf(normalizedEvidence);
    if (!normalizedEvidence || start < 0) { issues.push(`${at}.evidenceText is not present in the normalized intent`); continue; }
    validated.push({ kind, id: raw.id as string, evidenceText: raw.evidenceText as string, confidence: Math.min(0.75, raw.confidence as number), normalizedEvidence, ownerIds, start, end: start + normalizedEvidence.length });
  }
  if (issues.length) return { issues, signals: [], digest: routerRecordDigest([]) };

  const deduped = new Map<string, (typeof validated)[number]>();
  for (const h of validated) {
    const key = `${h.kind}\0${h.id}\0${h.normalizedEvidence}`;
    if (!deduped.has(key) || h.confidence > deduped.get(key)!.confidence) deduped.set(key, h);
  }
  const values = [...deduped.values()];
  const projection: SemanticHintProjection[] = values
    .map((h) => ({ kind: h.kind, id: h.id, confidence: round(h.confidence), evidenceDigest: evidenceDigest(h.normalizedEvidence) }))
    .sort((a, b) => `${a.kind}:${a.id}:${a.confidence}:${a.evidenceDigest}`.localeCompare(`${b.kind}:${b.id}:${b.confidence}:${b.evidenceDigest}`));
  const signals = values.map((h): MatchedRoutingSignal => ({
    kind: h.kind as RoutingSignalKind, id: h.id, confidence: round(h.confidence), source: "host-semantic",
    evidenceEligible: false, phrase: h.normalizedEvidence, ownerIds: h.ownerIds, start: h.start, end: h.end,
    ...originalSpan(prompt, h.start, h.end),
  })).sort((a, b) => a.start - b.start || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  return { issues, signals, digest: routerRecordDigest(projection) };
};

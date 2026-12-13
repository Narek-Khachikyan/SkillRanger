import { createHash } from "node:crypto";
import { canonicalizeJson } from "../store.ts";
import type { OwnerCanonicalAllowlists, RoutingSignalKind, RoutingVocabularyLocale } from "./types.ts";
import { normalizeRoutingText } from "./normalize.ts";
import { isCanonicalId } from "../canonical.ts";

export const routingVocabularyLimits = {
  maxFileBytes: 524_288, maxEntries: 512, maxPhrasesPerEntry: 128, maxPhraseBytes: 256,
  maxNegativePhrasesPerEntry: 64, maxTotalBytes: 8_388_608, maxTotalNormalizedPhrases: 65_536, maxTotalNormalizedPhraseTokens: 524_288,
} as const;

export type RoutingVocabularyFailureReason = "routing-vocabulary-invalid" | "routing-vocabulary-limit-exceeded" | "routing-vocabulary-collision";
export class RoutingVocabularyValidationError extends Error {
  readonly reason: RoutingVocabularyFailureReason;
  constructor(reason: RoutingVocabularyFailureReason, message: string) { super(message); this.reason = reason; }
}
export type ValidatedRoutingClaim = {
  normalizedPhrase: string; exactPhrases: string[]; kind: RoutingSignalKind; id: string;
  ownerIds: string[]; locales: RoutingVocabularyLocale[]; negativePhrases: string[];
  weight: number; priority: number; origin: "explicit" | "baseline"; evidenceEligible: boolean;
};
export type ValidatedRoutingVocabulary = {
  ownerKey: `core:core` | `domain:${string}`; bytes: number; claims: ValidatedRoutingClaim[];
  intentMappings: ReadonlyMap<string, readonly string[]>; creatableArtifactIds: ReadonlySet<string>;
};

const kindOrder: RoutingSignalKind[] = ["domain", "action", "artifact", "intent", "technology", "quality", "constraint", "acceptance"];
const kinds = new Set<RoutingSignalKind>(kindOrder);
const locales = new Set<RoutingVocabularyLocale>(["en", "ru", "mixed"]);
const ALLOWLIST_KEY: Record<RoutingSignalKind, keyof OwnerCanonicalAllowlists> = {
  domain: "domainIds", action: "actionIds", artifact: "artifactIds", intent: "intentIds",
  technology: "technologyIds", quality: "qualityIds", constraint: "constraintIds", acceptance: "acceptanceIds",
};

const invalid = (msg: string): never => { throw new RoutingVocabularyValidationError("routing-vocabulary-invalid", msg); };
const limit = (msg: string): never => { throw new RoutingVocabularyValidationError("routing-vocabulary-limit-exceeded", msg); };
const exactKeys = (v: Record<string, unknown>, allowed: readonly string[], at: string) => {
  const unknown = Object.keys(v).find((k) => !allowed.includes(k));
  if (unknown) invalid(`${at}.${unknown} is an unknown property`);
};
const record = (v: unknown, at: string): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : invalid(`${at} must be an object`);
const unsafePhrase = (v: string) => /[`\0]|\$\(|[\[\]{}*?]|\.\*/u.test(v);

const strings = (v: unknown, at: string, opts: { min: number; max: number; canonical?: boolean }) => {
  if (!Array.isArray(v)) return invalid(`${at} must be an array`);
  if (v.length < opts.min) invalid(`${at} must contain at least ${opts.min} item`);
  if (v.length > opts.max) limit(`${at} exceeds ${opts.max} items`);
  const result = v.map((item, i) => {
    const text = typeof item === "string" ? item : invalid(`${at}[${i}] must be a string`);
    if (!text.trim()) invalid(`${at}[${i}] must be a non-empty string`);
    if (opts.canonical && !isCanonicalId(text)) invalid(`${at}[${i}] must be a canonical id`);
    return text;
  });
  if (new Set(result).size !== result.length) invalid(`${at} must contain unique values`);
  return result;
};

const checkPhrase = (phrase: string, at: string, seen: Set<string>) => {
  const normalized = normalizeRoutingText(phrase).normalized;
  if (Buffer.byteLength(phrase, "utf8") > routingVocabularyLimits.maxPhraseBytes || Buffer.byteLength(normalized, "utf8") > routingVocabularyLimits.maxPhraseBytes) limit(`${at} exceeds byte limit`);
  if (!normalized || unsafePhrase(phrase)) invalid(`${at} is unsafe`);
  if (seen.has(normalized)) invalid(`${at.replace(/\[\d+\]$/, "")} contains duplicate normalized phrases`);
  seen.add(normalized);
  return normalized;
};

export const validateRoutingVocabulary = (input: {
  vocabulary: unknown; ownerKey: `core:core` | `domain:${string}`; allowlists: OwnerCanonicalAllowlists;
  skillIntentIds?: ReadonlySet<string>; byteLength?: number; origin?: "explicit" | "baseline";
}): ValidatedRoutingVocabulary => {
  const value = record(input.vocabulary, "routing vocabulary");
  exactKeys(value, ["schemaVersion", "owner", "intentMappings", "creatableArtifactIds", "entries"], "routing vocabulary");
  if (value.schemaVersion !== "routing-vocabulary/1.0") invalid("routing vocabulary schemaVersion is invalid");
  const owner = record(value.owner, "routing vocabulary.owner");
  exactKeys(owner, ["kind", "id"], "routing vocabulary.owner");
  if ((owner.kind !== "core" && owner.kind !== "domain") || typeof owner.id !== "string" || !isCanonicalId(owner.id)) invalid("routing vocabulary.owner is invalid");
  if (`${owner.kind}:${owner.id}` !== input.ownerKey || (owner.kind === "core" && owner.id !== "core")) invalid(`routing vocabulary owner does not match ${input.ownerKey}`);

  const bytes = input.byteLength ?? Buffer.byteLength(canonicalizeJson(input.vocabulary), "utf8");
  if (bytes > routingVocabularyLimits.maxFileBytes) limit("routing vocabulary file exceeds byte limit");
  if (!Array.isArray(value.entries)) return invalid("routing vocabulary.entries must be an array");
  if (!value.entries.length) invalid("routing vocabulary.entries must be non-empty");
  if (value.entries.length > routingVocabularyLimits.maxEntries) limit("routing vocabulary.entries exceeds limit");

  const origin = input.origin ?? "explicit", claims: ValidatedRoutingClaim[] = [];
  for (const [ei, rawEntry] of value.entries.entries()) {
    const at = `routing vocabulary.entries[${ei}]`, entry = record(rawEntry, at);
    exactKeys(entry, ["kind", "id", "locale", "phrases", "negativePhrases", "weight", "priority"], at);
    if (!kinds.has(entry.kind as RoutingSignalKind)) invalid(`${at}.kind is invalid`);
    const kind = entry.kind as RoutingSignalKind;
    const entryId = typeof entry.id === "string" && isCanonicalId(entry.id) ? entry.id : invalid(`${at}.id is invalid`);
    if (!(input.allowlists[ALLOWLIST_KEY[kind]] as ReadonlySet<string>).has(entryId)) invalid(`${at}.id is not allowed for ${input.ownerKey}`);
    if (!locales.has(entry.locale as RoutingVocabularyLocale)) invalid(`${at}.locale is invalid`);
    if (entry.weight !== undefined && (typeof entry.weight !== "number" || !Number.isFinite(entry.weight) || entry.weight < 0.1 || entry.weight > 1)) invalid(`${at}.weight is invalid`);
    if (entry.priority !== undefined && (!Number.isInteger(entry.priority) || (entry.priority as number) < 0 || (entry.priority as number) > 100)) invalid(`${at}.priority is invalid`);

    const phrases = strings(entry.phrases, `${at}.phrases`, { min: 1, max: routingVocabularyLimits.maxPhrasesPerEntry });
    const negPhrases = entry.negativePhrases === undefined ? [] : strings(entry.negativePhrases, `${at}.negativePhrases`, { min: 1, max: routingVocabularyLimits.maxNegativePhrasesPerEntry });
    const normPos = new Set<string>(), normNeg = new Set<string>(), startLen = claims.length;
    for (const [pi, phrase] of phrases.entries()) {
      claims.push({
        normalizedPhrase: checkPhrase(phrase, `${at}.phrases[${pi}]`, normPos),
        exactPhrases: [phrase.normalize("NFKC").toLocaleLowerCase("und")],
        kind, id: entryId, ownerIds: [owner.id as string], locales: [entry.locale as RoutingVocabularyLocale],
        negativePhrases: [], weight: (entry.weight as number | undefined) ?? 1, priority: (entry.priority as number | undefined) ?? 50,
        origin, evidenceEligible: origin === "explicit",
      });
    }
    for (const [pi, phrase] of negPhrases.entries()) {
      if (normPos.has(checkPhrase(phrase, `${at}.negativePhrases[${pi}]`, normNeg))) invalid(`${at} uses the same positive and negative phrase`);
    }
    const sortedNeg = [...normNeg].sort();
    for (let i = startLen; i < claims.length; i += 1) claims[i].negativePhrases = sortedNeg;
  }

  const intentMappings = new Map<string, readonly string[]>();
  if (value.intentMappings !== undefined) {
    if (!Array.isArray(value.intentMappings)) return invalid("routing vocabulary.intentMappings must be an array");
    if (!value.intentMappings.length) invalid("routing vocabulary.intentMappings must be non-empty");
    for (const [i, rawMap] of value.intentMappings.entries()) {
      const at = `routing vocabulary.intentMappings[${i}]`, m = record(rawMap, at);
      exactKeys(m, ["signalId", "skillIntentIds"], at);
      const signalId = typeof m.signalId === "string" && input.allowlists.intentIds.has(m.signalId) ? m.signalId : invalid(`${at}.signalId is invalid`);
      if (intentMappings.has(signalId)) invalid(`${at}.signalId is duplicated`);
      const skillIntentIds = strings(m.skillIntentIds, `${at}.skillIntentIds`, { min: 1, max: 512, canonical: true });
      if (skillIntentIds.some((id) => !input.skillIntentIds?.has(id))) invalid(`${at}.skillIntentIds contains an unknown owner skill intent`);
      intentMappings.set(signalId, skillIntentIds);
    }
  }
  const creatableArtifactIds = new Set<string>(value.creatableArtifactIds === undefined ? [] : strings(value.creatableArtifactIds, "routing vocabulary.creatableArtifactIds", { min: 1, max: 512, canonical: true }));
  if ([...creatableArtifactIds].some((id) => !input.allowlists.artifactIds.has(id))) invalid("routing vocabulary.creatableArtifactIds contains an unknown owner artifact");
  return { ownerKey: input.ownerKey, bytes, claims, intentMappings, creatableArtifactIds };
};

const digestPhrase = (p: string) => createHash("sha256").update(p).digest("hex");
const intersect = (sets: string[][]) => sets.slice(1).reduce<string[]>((s, vals) => s.filter((v) => vals.includes(v)), sets[0] ?? []);

export const validateRoutingVocabularyRegistry = (sources: ValidatedRoutingVocabulary[]): ValidatedRoutingClaim[] => {
  if (sources.reduce((sum, s) => sum + s.bytes, 0) > routingVocabularyLimits.maxTotalBytes) limit("routing vocabulary registry exceeds byte limit");
  const grouped = new Map<string, ValidatedRoutingClaim[]>();
  for (const c of sources.flatMap(({ claims }) => claims)) { const k = `${c.normalizedPhrase}\0${c.kind}\0${c.id}`; grouped.set(k, [...(grouped.get(k) ?? []), c]); }
  const merged: ValidatedRoutingClaim[] = [];
  for (const group of grouped.values()) {
    const explicit = group.filter(({ origin }) => origin === "explicit");
    if (new Set(explicit.flatMap(({ ownerIds }) => ownerIds)).size > 1) {
      const c = group[0];
      throw new RoutingVocabularyValidationError("routing-vocabulary-collision", `phrase ${digestPhrase(c.normalizedPhrase)} has duplicate explicit ${c.kind}:${c.id} owners`);
    }
    const sel = explicit.length ? explicit : group;
    merged.push({
      ...sel[0], ownerIds: [...new Set(sel.flatMap((x) => x.ownerIds))].sort(),
      exactPhrases: [...new Set(sel.flatMap((x) => x.exactPhrases))].sort(),
      locales: [...new Set(sel.flatMap((x) => x.locales))].sort() as RoutingVocabularyLocale[],
      negativePhrases: [...new Set(sel.flatMap((x) => x.negativePhrases))].sort(),
      weight: Math.max(...sel.map((x) => x.weight)), priority: Math.max(...sel.map((x) => x.priority)),
      origin: explicit.length ? "explicit" : "baseline", evidenceEligible: explicit.length > 0,
    });
  }
  const byPhraseKind = new Map<string, ValidatedRoutingClaim[]>();
  for (const c of merged) { const k = `${c.normalizedPhrase}\0${c.kind}`; byPhraseKind.set(k, [...(byPhraseKind.get(k) ?? []), c]); }
  for (const group of byPhraseKind.values()) {
    if (new Set(group.map(({ id }) => id)).size > 1 && !intersect(group.map(({ ownerIds }) => ownerIds)).length) {
      throw new RoutingVocabularyValidationError("routing-vocabulary-collision", `phrase ${digestPhrase(group[0].normalizedPhrase)} has conflicting ${group[0].kind} claims`);
    }
  }
  if (merged.length > routingVocabularyLimits.maxTotalNormalizedPhrases) limit("routing vocabulary registry exceeds normalized phrase limit");
  if (merged.reduce((sum, c) => sum + c.normalizedPhrase.split(" ").length, 0) > routingVocabularyLimits.maxTotalNormalizedPhraseTokens) limit("routing vocabulary registry exceeds normalized token limit");
  return merged.sort((a, b) => a.normalizedPhrase.localeCompare(b.normalizedPhrase) || kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.id.localeCompare(b.id));
};

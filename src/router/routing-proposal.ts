import { createHash } from "node:crypto";
import { assertValidCatalogReceipt, type SkillCatalogSnapshot } from "./catalog.ts";
import type { RoutingContext } from "./context.ts";
import { isCanonicalId } from "./canonical.ts";
import { canonicalizeJson, routerRecordDigest } from "./store.ts";
import type { MatchedRoutingSignal } from "./vocabulary/match.ts";
import type { OwnerCanonicalAllowlists, RoutingSignalKind } from "./vocabulary/types.ts";
import { normalizeRoutingText } from "./vocabulary/normalize.ts";

export const routingProposalSchemaVersion = "routing-proposal/1.0" as const;
export const routingProposalLimits = {
  maxBytes: 32_768, maxInterpretationItems: 32, maxNominations: 16, maxPrimaryNominations: 3,
  maxCompanionNominations: 2, maxVerificationNominations: 2, maxEvidenceBytes: 512, maxCatalogReceiptBytes: 8_192,
} as const;

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const nominationRoles = new Set(["primary", "companion", "verification"] as const);
const interpretationFields = [
  ["domains", "domain"], ["actions", "action"], ["artifactTypes", "artifact"],
  ["intentTags", "intent"], ["technologyTags", "technology"], ["qualityGoals", "quality"],
] as const;
const OWNER_FIELD: Record<RoutingSignalKind, keyof OwnerCanonicalAllowlists> = {
  domain: "domainIds", action: "actionIds", artifact: "artifactIds", intent: "intentIds",
  technology: "technologyIds", quality: "qualityIds", constraint: "constraintIds", acceptance: "acceptanceIds",
};
const SKILL_FIELD = { action: "actions", artifact: "artifactTypes", intent: "intentTags", technology: "technologyTags", quality: "qualityGoals" } as const;

export type RoutingProposalRole = "primary" | "companion" | "verification";
export type RoutingProposalInterpretation = { domains: string[]; actions: string[]; artifactTypes: string[]; intentTags: string[]; technologyTags: string[]; qualityGoals: string[] };
export type RoutingProposalNomination = { skillId: string; role: string; confidence: number; evidenceText: string };
export type RoutingProposalInput = {
  schemaVersion: typeof routingProposalSchemaVersion; catalogDigest: string; catalogReceipt: string;
  interpretation: RoutingProposalInterpretation; nominations: RoutingProposalNomination[]; ambiguity?: { primarySkillIds: string[] };
};
export type RoutingProposalRejection = { skillId?: string; reasonCode: string };
export type RoutingProposalProjection = {
  schemaVersion: typeof routingProposalSchemaVersion; catalogDigest: string; proposalDigest: string;
  interpretation: RoutingProposalInterpretation;
  nominations: Array<{ skillId: string; role: RoutingProposalRole; confidence: number; evidenceDigest: string }>;
  rejections: RoutingProposalRejection[]; ambiguity?: { primarySkillIds: string[] };
};
export type ValidatedRoutingProposalNomination = RoutingProposalProjection["nominations"][number] & { normalizedEvidence: string };
export type ValidatedRoutingProposal = {
  catalogDigest: string; proposalDigest: string; interpretation: RoutingProposalInterpretation;
  nominations: ValidatedRoutingProposalNomination[]; rejections: RoutingProposalRejection[];
  ambiguity?: { primarySkillIds: string[] }; semanticSignals: MatchedRoutingSignal[]; projection: RoutingProposalProjection;
};
export type RoutingProposalRefresh = {
  status: "catalog_refresh_required";
  reasonCode: "catalog-digest-mismatch" | "catalog-receipt-invalid" | "catalog-receipt-expired" | "catalog-incomplete";
  currentCatalogDigest: string; nextTool: "inspect_skill_catalog";
};

export class RoutingProposalError extends Error {
  readonly code = "routing-proposal-invalid" as const;
  readonly details?: Record<string, unknown>;
  constructor(message: string, details?: Record<string, unknown>) { super(message); this.name = "RoutingProposalError"; this.details = details; }
}

const invalid = (message: string, details?: Record<string, unknown>): never => { throw new RoutingProposalError(message, details); };
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const isJsonValue = (v: unknown, seen = new WeakSet<object>()): boolean => {
  if (v === null || typeof v === "string" || typeof v === "boolean") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "object" || seen.has(v)) return false;
  seen.add(v);
  const ok = Array.isArray(v) ? v.every((e) => isJsonValue(e, seen)) : Object.getPrototypeOf(v) === Object.prototype && Object.values(v).every((e) => isJsonValue(e, seen));
  seen.delete(v);
  return ok;
};

const exactKeys = (v: Record<string, unknown>, req: string[], opt: string[], at: string) => {
  const allowed = new Set([...req, ...opt]);
  const unknown = Object.keys(v).find((k) => !allowed.has(k));
  if (unknown) invalid(`${at}.${unknown} is an unknown property.`, { field: `${at}.${unknown}` });
  const missing = req.find((k) => !Object.hasOwn(v, k));
  if (missing) invalid(`${at}.${missing} is required.`, { field: `${at}.${missing}` });
};

const stringValue = (v: unknown, at: string, maxBytes = 128) =>
  typeof v === "string" && v.length && Buffer.byteLength(v, "utf8") <= maxBytes
    ? v : invalid(`${at} must be a non-empty string of at most ${maxBytes} UTF-8 bytes.`, { field: at });

const canonicalId = (v: string, at: string) => isCanonicalId(v) ? v : invalid(`${at} must be a canonical ID.`, { field: at });

const stringArray = (v: unknown, at: string, maxItems: number): string[] => {
  if (!Array.isArray(v) || v.length > maxItems) return invalid(`${at} must be an array of at most ${maxItems} canonical IDs.`, { field: at });
  const result = v.map((e, i) => canonicalId(stringValue(e, `${at}[${i}]`), `${at}[${i}]`));
  if (new Set(result).size !== result.length) invalid(`${at} must contain unique IDs.`, { field: at });
  return result;
};

const assertStructuralObject = (value: unknown): RoutingProposalInput => {
  if (!isJsonValue(value)) invalid("routingProposal must contain only structural JSON values.");
  if (!isRecord(value)) return invalid("routingProposal must be a plain JSON object.");
  exactKeys(value, ["schemaVersion", "catalogDigest", "catalogReceipt", "interpretation", "nominations"], ["ambiguity"], "routingProposal");
  if (value.schemaVersion !== routingProposalSchemaVersion) invalid("routingProposal.schemaVersion is invalid.", { field: "routingProposal.schemaVersion" });
  if (typeof value.catalogDigest !== "string" || !digestPattern.test(value.catalogDigest)) invalid("routingProposal.catalogDigest is invalid.", { field: "routingProposal.catalogDigest" });
  const receipt = stringValue(value.catalogReceipt, "routingProposal.catalogReceipt", routingProposalLimits.maxCatalogReceiptBytes);

  const rawInterp = value.interpretation;
  if (!isRecord(rawInterp)) return invalid("routingProposal.interpretation must be an object.", { field: "routingProposal.interpretation" });
  exactKeys(rawInterp, interpretationFields.map(([f]) => f), [], "routingProposal.interpretation");
  const interpretation = Object.fromEntries(interpretationFields.map(([f]) => [
    f, stringArray(rawInterp[f], `routingProposal.interpretation.${f}`, routingProposalLimits.maxInterpretationItems),
  ])) as unknown as RoutingProposalInterpretation;

  if (!Array.isArray(value.nominations) || !value.nominations.length || value.nominations.length > routingProposalLimits.maxNominations) {
    return invalid(`routingProposal.nominations must contain between 1 and ${routingProposalLimits.maxNominations} items.`, { field: "routingProposal.nominations" });
  }
  const nominations: RoutingProposalNomination[] = value.nominations.map((entry, i) => {
    const at = `routingProposal.nominations[${i}]`;
    if (!isRecord(entry)) return invalid(`${at} must be an object.`, { field: at });
    exactKeys(entry, ["skillId", "role", "confidence", "evidenceText"], [], at);
    for (const f of ["skillId", "role", "evidenceText"] as const) if (typeof entry[f] !== "string") invalid(`${at}.${f} must be a string.`, { field: `${at}.${f}` });
    if (typeof entry.confidence !== "number" || !Number.isFinite(entry.confidence) || entry.confidence < 0 || entry.confidence > 1) invalid(`${at}.confidence must be a finite number between 0 and 1.`, { field: `${at}.confidence` });
    return { skillId: entry.skillId as string, role: entry.role as string, confidence: entry.confidence as number, evidenceText: entry.evidenceText as string };
  });

  let ambiguity: RoutingProposalInput["ambiguity"];
  if (value.ambiguity !== undefined) {
    if (!isRecord(value.ambiguity)) return invalid("routingProposal.ambiguity must be an object.", { field: "routingProposal.ambiguity" });
    exactKeys(value.ambiguity, ["primarySkillIds"], [], "routingProposal.ambiguity");
    const primarySkillIds = stringArray(value.ambiguity.primarySkillIds, "routingProposal.ambiguity.primarySkillIds", 3);
    if (primarySkillIds.length < 2) invalid("routingProposal.ambiguity.primarySkillIds must contain two or three IDs.", { field: "routingProposal.ambiguity.primarySkillIds" });
    ambiguity = { primarySkillIds };
  }

  const proposal: RoutingProposalInput = { schemaVersion: routingProposalSchemaVersion, catalogDigest: value.catalogDigest as string, catalogReceipt: receipt, interpretation, nominations, ...(ambiguity ? { ambiguity } : {}) };
  let bytes = 0;
  try { bytes = Buffer.byteLength(canonicalizeJson(proposal), "utf8"); } catch { invalid("routingProposal must contain only structural JSON values."); }
  if (bytes > routingProposalLimits.maxBytes) invalid(`routingProposal exceeds ${routingProposalLimits.maxBytes} UTF-8 bytes.`);
  return proposal;
};

export const validateRoutingProposalShape = (value: unknown) => assertStructuralObject(value);

const evidenceDigest = (v: string) => `sha256:${createHash("sha256").update(v, "utf8").digest("hex")}`;
const sortRejections = (list: RoutingProposalRejection[]) => [...list].sort((a, b) => `${a.skillId ?? ""}:${a.reasonCode}`.localeCompare(`${b.skillId ?? ""}:${b.reasonCode}`));

const ownerIdsFor = (kind: RoutingSignalKind, id: string, catalog: SkillCatalogSnapshot, ownerAllowlists?: ReadonlyMap<string, OwnerCanonicalAllowlists>) => {
  if (ownerAllowlists) {
    const field = OWNER_FIELD[kind];
    return [...ownerAllowlists].flatMap(([k, owner]) => (owner[field] as ReadonlySet<string>).has(id) ? [k === "core:core" ? "core" : k.replace(/^domain:/, "")] : []).sort();
  }
  if (kind === "domain") return catalog.domains.some(({ domainId }) => domainId === id) ? [id] : [];
  const field = SKILL_FIELD[kind as keyof typeof SKILL_FIELD] ?? "qualityGoals";
  const owners = catalog.skills.filter((s) => s[field].includes(id)).flatMap(({ domains }) => domains);
  if (kind === "action" || kind === "artifact" || kind === "quality") owners.push("core");
  return [...new Set(owners)].sort();
};

const semanticSignal = (kind: RoutingSignalKind, id: string, ownerIds: string[], phrase: string, index: number): MatchedRoutingSignal => ({
  kind, id, confidence: 0.75, source: "host-semantic", evidenceEligible: false, phrase, ownerIds, start: index, end: index + phrase.length, originalStart: 0, originalEnd: 0,
});

const refresh = (reasonCode: RoutingProposalRefresh["reasonCode"], currentCatalogDigest: string): RoutingProposalRefresh => ({
  status: "catalog_refresh_required", reasonCode, currentCatalogDigest, nextTool: "inspect_skill_catalog",
});

const validateCatalogBinding = (proposal: RoutingProposalInput, catalog: SkillCatalogSnapshot) => {
  if (proposal.catalogDigest !== catalog.digest) return refresh("catalog-digest-mismatch", catalog.digest);
  try { assertValidCatalogReceipt(proposal.catalogReceipt, catalog.digest, { expectedItemCount: catalog.skills.length }); return undefined; } catch (e) {
    const code = (e as { code?: string }).code, msg = e instanceof Error ? e.message : "";
    const reason = code === "catalog-digest-mismatch" ? "catalog-digest-mismatch"
      : code === "catalog-receipt-invalid" && /expired/i.test(msg) ? "catalog-receipt-expired"
      : code === "catalog-receipt-invalid" && /complete|item/i.test(msg) ? "catalog-incomplete" : "catalog-receipt-invalid";
    return refresh(reason, catalog.digest);
  }
};

export const validateRoutingProposalCatalogBinding = (input: { proposal: unknown; catalog: SkillCatalogSnapshot }): RoutingProposalRefresh | undefined =>
  validateCatalogBinding(assertStructuralObject(input.proposal), input.catalog);

export const validateRoutingProposal = (input: {
  proposal: unknown; prompt: string; catalog: SkillCatalogSnapshot; routingContext?: RoutingContext;
}): ValidatedRoutingProposal | RoutingProposalRefresh => {
  const proposal = assertStructuralObject(input.proposal);
  const bindingRefresh = validateCatalogBinding(proposal, input.catalog);
  if (bindingRefresh) return bindingRefresh;

  const ownerAllowlists = input.routingContext?.ownerAllowlists;
  for (const [field, kind] of interpretationFields) {
    for (const [i, id] of proposal.interpretation[field].entries()) {
      const loc = `routingProposal.interpretation.${field}[${i}]`;
      if (!ownerIdsFor(kind, canonicalId(id, loc), input.catalog, ownerAllowlists).length) invalid(`${loc} is not owner-scoped catalog metadata.`, { field: loc });
    }
  }

  const cards = new Map(input.catalog.skills.map((c) => [c.skillId, c]));
  const rejections: RoutingProposalRejection[] = [], accepted: ValidatedRoutingProposalNomination[] = [];
  const seenSkills = new Set<string>(), roleCounts = new Map<RoutingProposalRole, number>();
  const normalizedPrompt = normalizeRoutingText(input.prompt).normalized;

  for (const nom of proposal.nominations) {
    const skillId = isCanonicalId(nom.skillId) ? nom.skillId : undefined;
    const reject = (reasonCode: string, id = skillId) => rejections.push({ ...(id ? { skillId: id } : {}), reasonCode });
    if (!skillId) { reject("non-canonical-skill-id"); continue; }
    if (seenSkills.has(skillId)) { reject("duplicate-skill"); continue; }
    const card = cards.get(skillId);
    if (!card) { reject("skill-not-in-catalog"); continue; }
    if (!nominationRoles.has(nom.role as RoutingProposalRole)) { reject("role-not-allowed", skillId); continue; }
    const role = nom.role as RoutingProposalRole;
    if (!card.roles.includes(role)) { reject("role-not-published-by-skill", skillId); continue; }
    if (!Number.isFinite(nom.confidence) || nom.confidence < 0 || nom.confidence > 1) { reject("confidence-out-of-range", skillId); continue; }
    if (!nom.evidenceText.trim() || Buffer.byteLength(nom.evidenceText, "utf8") > routingProposalLimits.maxEvidenceBytes) { reject("evidence-invalid", skillId); continue; }
    const normalizedEvidence = normalizeRoutingText(nom.evidenceText).normalized;
    if (!normalizedEvidence || !normalizedPrompt.includes(normalizedEvidence)) { reject("evidence-not-in-normalized-prompt", skillId); continue; }
    const count = roleCounts.get(role) ?? 0;
    const roleLimit = role === "primary" ? (proposal.ambiguity?.primarySkillIds.length ?? routingProposalLimits.maxPrimaryNominations)
      : role === "companion" ? routingProposalLimits.maxCompanionNominations : routingProposalLimits.maxVerificationNominations;
    if (count >= roleLimit) { reject(role === "primary" && !proposal.ambiguity ? "primary-limit" : "role-limit", skillId); continue; }
    seenSkills.add(skillId); roleCounts.set(role, count + 1);
    accepted.push({ skillId, role, confidence: Math.round(nom.confidence * 1_000) / 1_000, evidenceDigest: evidenceDigest(normalizedEvidence), normalizedEvidence });
  }

  const primaryIds = accepted.filter(({ role }) => role === "primary").map(({ skillId }) => skillId);
  let ambiguity: RoutingProposalInput["ambiguity"];
  if (proposal.ambiguity) {
    const uniquePrimaryIds = [...new Set(proposal.ambiguity.primarySkillIds)];
    if (uniquePrimaryIds.some((id) => !primaryIds.includes(id))) {
      invalid(
        "routingProposal.ambiguity.primarySkillIds must identify valid primary nominations. The referenced primary nominations were rejected; see details.rejections and details.acceptedCount.",
        { field: "routingProposal.ambiguity.primarySkillIds", rejections: sortRejections(rejections).slice(0, routingProposalLimits.maxNominations), acceptedCount: accepted.length },
      );
    }
    ambiguity = { primarySkillIds: uniquePrimaryIds };
  }

  const interpretation = Object.fromEntries(interpretationFields.map(([f]) => [f, [...proposal.interpretation[f]].sort()])) as unknown as RoutingProposalInterpretation;
  const semanticSignals = interpretationFields.flatMap(([f, kind]) => interpretation[f].map((id, i) => semanticSignal(kind, id, ownerIdsFor(kind, id, input.catalog, ownerAllowlists), id, i)));
  accepted.filter(({ role }) => role === "primary").flatMap(({ skillId }) => cards.get(skillId)?.domains ?? [])
    .filter((id) => !interpretation.domains.includes(id))
    .forEach((id, i) => semanticSignals.push(semanticSignal("domain", id, [id], id, interpretationFields.length + i)));

  const projectionBase = {
    schemaVersion: routingProposalSchemaVersion, catalogDigest: input.catalog.digest, interpretation,
    nominations: accepted.map(({ normalizedEvidence: _, ...n }) => n), rejections: sortRejections(rejections), ...(ambiguity ? { ambiguity } : {}),
  };
  const proposalDigest = routerRecordDigest(projectionBase);
  const projection: RoutingProposalProjection = { ...projectionBase, proposalDigest };
  return { catalogDigest: input.catalog.digest, proposalDigest, interpretation, nominations: accepted, rejections: projection.rejections, ...(ambiguity ? { ambiguity } : {}), semanticSignals, projection };
};

const escapedRegExp = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const clauseStartAt = (source: string, start: number) => {
  let boundary = Math.max(...[".", "!", "?", "\n", ",", ";"].map((c) => source.lastIndexOf(c, start - 1))) + 1;
  for (const m of source.matchAll(/(?:^|[^\p{L}\p{N}_])(?:and|or|but|then|и|или|а|но|потом|затем)\s+/giu)) {
    const end = (m.index ?? 0) + m[0].length;
    if (end > start) break;
    boundary = Math.max(boundary, end);
  }
  return boundary;
};
const isNegatedChoice = (src: string, start: number) => {
  const p = src.slice(clauseStartAt(src, start), start);
  return /\b(?:do\s+not|don't|dont|avoid|never|not|without|exclude|skip)\b[^.!?\n]{0,80}$/iu.test(p) ||
    /(?:^|\s)(?:не|без)\s+(?:(?:используй|использовать|используйте|бери|брать|нужен|нужно|выбирай|выбирать|применяй|применить)\s*)?$/iu.test(p);
};
const isAffirmativeChoice = (src: string, start: number) => {
  const p = src.slice(clauseStartAt(src, start), start);
  return /(?:^|\s)(?:please\s+)?(?:use|select|choose|pick|apply|run|route(?:\s+(?:this|it))?\s+through|work\s+with)\s*:?\s+(?:(?:the|an?|exact|canonical|this)\s+)*(?:skill\s+)?(?:id\s+)?$/iu.test(p) ||
    /(?:^|\s)(?:пожалуйста\s+)?(?:используй|использовать|используйте|выбери|выбрать|выбирай|примени|применить|бери|брать|работай\s+с|через)\s*:?\s+(?:(?:этот|эту|точный|канонический)\s+)*(?:навык\s+)?(?:идентификатор\s+)?$/iu.test(p);
};
const isUrlOrCompoundToken = (src: string, start: number, end: number) => {
  const tStart = Math.max(src.lastIndexOf(" ", start - 1), src.lastIndexOf("\n", start - 1), src.lastIndexOf("\t", start - 1)) + 1;
  const nextWs = src.slice(end).search(/[\s]/u);
  const tEnd = nextWs === -1 ? src.length : end + nextWs;
  const tok = src.slice(tStart, tEnd);
  return tok.includes("://") || tok.includes("/") || tok.includes("\\") || (start > tStart && /[.@]/u.test(src[start - 1]!)) || (end < tEnd && /[.@]/u.test(src[end]!));
};

export const detectExplicitSkillChoice = (prompt: string, skillIds: Iterable<string>) => {
  const source = prompt.normalize("NFKC");
  const ranges: Array<[number, number]> = [...source.matchAll(/```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]*`/gu)].map((m) => [m.index, m.index + m[0].length]);
  const occurrences: Array<{ skillId: string; start: number }> = [];
  for (const skillId of [...new Set(skillIds)].filter(isCanonicalId).sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    for (const m of source.matchAll(new RegExp(`(^|[^\\p{L}\\p{N}_.-])(${escapedRegExp(skillId)})(?=$|[^\\p{L}\\p{N}_.-])`, "gu"))) {
      const start = (m.index ?? 0) + m[1].length;
      if (!ranges.some(([s, e]) => start >= s && start < e) && !isUrlOrCompoundToken(source, start, start + skillId.length) && !isNegatedChoice(source, start) && isAffirmativeChoice(source, start)) {
        occurrences.push({ skillId, start });
      }
    }
  }
  return occurrences.sort((a, b) => a.start - b.start || a.skillId.localeCompare(b.skillId))[0]?.skillId;
};

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { auditSkill } from "../audit/index.ts";
import { loadBundledRouterPacks, type BundledRouterPack } from "../domains/registry.ts";
import { defaultDomainsRoot, defaultRegistryRoot } from "../paths.ts";
import { assertSkillIntegrity, loadLocalRegistry } from "../registry/index.ts";
import type { AuditReport, RegistrySkill, RiskLevel } from "../types.ts";
import { routerRecordDigest } from "./store.ts";
import { loadBundledRoutingPacks, type LoadedRouterPack } from "./vocabulary/load.ts";

export const skillCatalogSchemaVersion = "skill-catalog/1.0" as const;
export const skillCatalogLimits = {
  defaultMaxItems: 16, defaultMaxBytes: 128_000, maxItems: 64, maxBytes: 256_000,
  maxTokenBytes: 8_192, receiptTtlMs: 15 * 60 * 1000,
} as const;

export type CatalogErrorCode =
  | "catalog-integrity" | "catalog-cursor-invalid" | "catalog-digest-mismatch"
  | "catalog-page-limit-invalid" | "catalog-page-limit-too-small" | "catalog-receipt-invalid";

export class SkillCatalogError extends Error {
  readonly code: CatalogErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: CatalogErrorCode, message: string, details?: Record<string, unknown>) {
    super(message); this.name = "SkillCatalogError"; this.code = code; this.details = details;
  }
}

export type SkillCatalogDomain = { domainId: string; displayName: string; description: string };
export type SkillCatalogCard = {
  skillId: string; displayName: string; description: string; version: string;
  domains: string[]; roles: string[]; actions: string[]; artifactTypes: string[];
  intentTags: string[]; technologyTags: string[]; qualityGoals: string[];
  requiredCapabilities: string[]; riskLevel: RiskLevel; supportedAgents: string[];
};
export type SkillCatalogPage = {
  ok: true; schemaVersion: typeof skillCatalogSchemaVersion; catalogDigest: string;
  domains: SkillCatalogDomain[]; skills: SkillCatalogCard[]; nextCursor: string | null; complete: boolean; catalogReceipt?: string;
};
export type SkillCatalogSnapshot = { domains: SkillCatalogDomain[]; skills: SkillCatalogCard[]; digest: string };
export type InspectSkillCatalogInput = { cursor?: string; expectedCatalogDigest?: string; maxItems?: number; maxBytes?: number };
export type SkillCatalogLoaders = {
  loadSkills?: (registryRoot: string) => Promise<RegistrySkill[]>;
  loadDomains?: (domainsRoot: string) => Promise<BundledRouterPack[]>;
  loadRoutingPacks?: (packs: BundledRouterPack[]) => Promise<LoadedRouterPack[]>;
  auditSkill?: (skill: RegistrySkill) => Promise<AuditReport>;
};
export type SkillCatalogSourceOptions = { registryRoot?: string; domainsRoot?: string; loaders?: SkillCatalogLoaders; now?: number | Date | (() => number | Date) };
export type CatalogReceiptValidationOptions = { expectedItemCount?: number; now?: number | Date };

type CursorPayload = { kind: "cursor"; schemaVersion: typeof skillCatalogSchemaVersion; catalogDigest: string; offset: number; page: number; maxItems: number; maxBytes: number; previousPageDigest: string };
type ReceiptPayload = { kind: "receipt"; schemaVersion: typeof skillCatalogSchemaVersion; catalogDigest: string; page: number; itemCount: number; chainDigest: string; issuedAt: number; expiresAt: number };

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const tokenSecret = randomBytes(32);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const canonStrings = (v?: ReadonlyArray<string>) => [...new Set(v ?? [])].sort(cmp);
const isIntIn = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
const tokenErr = (kind: "cursor" | "receipt", msg: string): never => { throw new SkillCatalogError(kind === "cursor" ? "catalog-cursor-invalid" : "catalog-receipt-invalid", msg); };

const signToken = (prefix: string, payload: object) => {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${prefix}${encoded}.${createHmac("sha256", tokenSecret).update(`${prefix}${encoded}`, "utf8").digest("base64url")}`;
};

const readToken = <T extends object>(token: unknown, prefix: string, kind: "cursor" | "receipt") => {
  if (typeof token !== "string" || token.length > skillCatalogLimits.maxTokenBytes || !token.startsWith(prefix)) return tokenErr(kind, `Invalid catalog ${kind} token.`);
  const value = token.slice(prefix.length), sep = value.lastIndexOf(".");
  if (sep <= 0 || sep === value.length - 1) return tokenErr(kind, `Invalid catalog ${kind} token.`);
  const encoded = value.slice(0, sep);
  const sig = Buffer.from(value.slice(sep + 1), "base64url");
  const exp = Buffer.from(createHmac("sha256", tokenSecret).update(`${prefix}${encoded}`, "utf8").digest("base64url"), "base64url");
  if (sig.length !== exp.length || !timingSafeEqual(sig, exp)) return tokenErr(kind, `Invalid catalog ${kind} token signature.`);
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch { return tokenErr(kind, `Invalid catalog ${kind} token payload.`); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return tokenErr(kind, `Invalid catalog ${kind} token payload.`);
  return parsed as T;
};

const assertDigest = (v: unknown, name: string) => typeof v === "string" && digestPattern.test(v)
  ? v : (() => { throw new SkillCatalogError("catalog-digest-mismatch", `${name} must be a canonical catalog digest.`, { argument: name }); })();

const pageLimit = (v: unknown, name: "maxItems" | "maxBytes", fallback: number) => {
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !isIntIn(v, 1, skillCatalogLimits[name])) {
    throw new SkillCatalogError("catalog-page-limit-invalid", `${name} must be an integer between 1 and ${skillCatalogLimits[name]}.`, { argument: name });
  }
  return v;
};

const validateCursor = (p: CursorPayload) => (
  p.kind === "cursor" && p.schemaVersion === skillCatalogSchemaVersion && digestPattern.test(p.catalogDigest) &&
  digestPattern.test(p.previousPageDigest) && isIntIn(p.offset, 1) && isIntIn(p.page, 1) &&
  isIntIn(p.maxItems, 1, skillCatalogLimits.maxItems) && isIntIn(p.maxBytes, 1, skillCatalogLimits.maxBytes)
) ? p : tokenErr("cursor", "Invalid catalog cursor payload.");

const validateReceipt = (p: ReceiptPayload) => (
  p.kind === "receipt" && p.schemaVersion === skillCatalogSchemaVersion && digestPattern.test(p.catalogDigest) &&
  digestPattern.test(p.chainDigest) && isIntIn(p.page, 1) && isIntIn(p.itemCount, 0) &&
  isIntIn(p.issuedAt, 0) && Number.isSafeInteger(p.expiresAt) && p.expiresAt > p.issuedAt
) ? p : tokenErr("receipt", "Invalid catalog receipt payload.");

const catalogNow = (v?: number | Date | (() => number | Date)) => {
  const raw = typeof v === "function" ? v() : v;
  const ts = raw instanceof Date ? raw.getTime() : raw ?? Date.now();
  if (!isIntIn(ts, 0)) throw new SkillCatalogError("catalog-receipt-invalid", "Catalog receipt clock is invalid.");
  return ts;
};

const domainCard = (p: BundledRouterPack): SkillCatalogDomain => ({ domainId: p.id, displayName: p.displayName, description: p.description ?? `${p.displayName} domain pack.` });

const canonicalDomainManifest = (pack: BundledRouterPack, routingPack?: LoadedRouterPack) => ({
  schemaVersion: pack.schemaVersion, id: pack.id, displayName: pack.displayName,
  ...(pack.description === undefined ? {} : { description: pack.description }),
  version: pack.version, ...(pack.schemaVersion === "1.2" ? { releaseVersion: pack.releaseVersion } : {}),
  coreApi: pack.coreApi, skillIdPrefix: pack.skillIdPrefix, capabilities: canonStrings(pack.capabilities),
  routing: {
    aliases: canonStrings(pack.routing?.aliases), intentTags: canonStrings(pack.routing?.intentTags),
    artifactTypes: canonStrings(pack.routing?.artifactTypes), technologyTags: canonStrings(pack.routing?.technologyTags),
    projectTags: canonStrings(pack.routing?.projectTags),
  },
  artifacts: pack.artifacts,
  ownership: pack.ownership.map((rule) => ({
    intent: rule.intent, primarySkill: rule.primarySkill, supportingSkills: canonStrings(rule.supportingSkills),
    ...(rule.requiresEvidence === undefined ? {} : {
      requiresEvidence: rule.requiresEvidence.map((e) => typeof e === "string" ? e : { kind: e.kind, id: e.id, allowedSources: canonStrings(e.allowedSources) }),
    }),
  })).sort((a, b) => cmp(`${a.intent}:${a.primarySkill}`, `${b.intent}:${b.primarySkill}`)),
  ...(routingPack?.vocabulary === undefined ? {} : { routingVocabulary: routingPack.vocabulary }),
});

const skillCard = (skill: RegistrySkill, audit: AuditReport, domains: ReadonlySet<string>): SkillCatalogCard => {
  const r = skill.manifest.routing;
  if (!r || !r.roles?.length || !r.domains?.length || !r.actions?.length || !r.artifactTypes?.length || !r.intentTags?.length || !r.technologyTags?.length || !r.qualityGoals?.length) {
    throw new SkillCatalogError("catalog-integrity", `Bundled skill ${skill.manifest.id} does not expose complete routing metadata.`, { skillId: skill.manifest.id });
  }
  const skillDomains = canonStrings(r.domains);
  if (skillDomains.some((id) => !domains.has(id))) throw new SkillCatalogError("catalog-integrity", `Bundled skill ${skill.manifest.id} references an unknown Domain Pack.`, { skillId: skill.manifest.id });
  return {
    skillId: skill.manifest.id, displayName: skill.manifest.displayName, description: skill.manifest.description, version: skill.manifest.version,
    domains: skillDomains, roles: canonStrings(r.roles), actions: canonStrings(r.actions), artifactTypes: canonStrings(r.artifactTypes),
    intentTags: canonStrings(r.intentTags), technologyTags: canonStrings(r.technologyTags), qualityGoals: canonStrings(r.qualityGoals),
    requiredCapabilities: canonStrings([...(r.requiredCapabilities ?? []), ...(skill.manifest.verification?.requiredCapabilities ?? [])]),
    riskLevel: audit.riskLevel, supportedAgents: canonStrings(skill.manifest.supportedAgents),
  };
};

const loadSnapshot = async (options: SkillCatalogSourceOptions = {}): Promise<SkillCatalogSnapshot> => {
  const loaders = options.loaders ?? {};
  let skills: RegistrySkill[], packs: BundledRouterPack[], routingPacks: LoadedRouterPack[];
  try {
    [skills, packs] = await Promise.all([
      (loaders.loadSkills ?? loadLocalRegistry)(options.registryRoot ?? defaultRegistryRoot),
      (loaders.loadDomains ?? loadBundledRouterPacks)(options.domainsRoot ?? defaultDomainsRoot),
    ]);
    routingPacks = await (loaders.loadRoutingPacks ?? loadBundledRoutingPacks)(packs);
  } catch (e) {
    if (e instanceof SkillCatalogError) throw e;
    throw new SkillCatalogError("catalog-integrity", e instanceof Error ? e.message : String(e));
  }

  const sortedPacks = [...packs].sort((a, b) => cmp(a.id, b.id));
  const domainIds = new Set(sortedPacks.map(({ id }) => id));
  const routingIds = new Set(routingPacks.map(({ domainId }) => domainId));
  if (!sortedPacks.length || domainIds.size !== sortedPacks.length || routingIds.size !== routingPacks.length || routingIds.size !== domainIds.size || [...domainIds].some((id) => !routingIds.has(id))) {
    throw new SkillCatalogError("catalog-integrity", "Bundled Domain Pack ids must be unique.");
  }
  const sortedSkills = [...skills].sort((a, b) => cmp(a.manifest.id, b.manifest.id));
  if (!sortedSkills.length || new Set(sortedSkills.map(({ manifest }) => manifest.id)).size !== sortedSkills.length) {
    throw new SkillCatalogError("catalog-integrity", "Bundled skill ids must be unique.");
  }

  const audited = await Promise.all(sortedSkills.map(async (skill) => {
    try {
      if (skill.manifest.source.type !== "curated" || skill.manifest.source.registry !== "local") throw new Error(`Bundled skill ${skill.manifest.id} is not from the curated local registry.`);
      await assertSkillIntegrity(skill);
      const audit = await (loaders.auditSkill ?? auditSkill)(skill);
      if (audit.checksum !== skill.checksum) throw new Error(`Audit checksum does not match bundled skill ${skill.manifest.id}.`);
      if (audit.riskLevel === "block") throw new Error(`Bundled skill ${skill.manifest.id} is blocked by static audit.`);
      return { skill, audit, card: skillCard(skill, audit, domainIds) };
    } catch (e) {
      if (e instanceof SkillCatalogError) throw e;
      throw new SkillCatalogError("catalog-integrity", e instanceof Error ? e.message : String(e), { skillId: skill.manifest.id });
    }
  }));

  const digest = routerRecordDigest({
    schemaVersion: skillCatalogSchemaVersion,
    domains: sortedPacks.map((pack) => ({ card: domainCard(pack), manifest: canonicalDomainManifest(pack, routingPacks.find(({ domainId }) => domainId === pack.id)) })),
    skills: audited.map(({ skill, audit, card }) => ({
      card, packageChecksum: skill.checksum, manifest: skill.manifest,
      audit: {
        checksum: audit.checksum, riskLevel: audit.riskLevel, securityScore: audit.securityScore,
        findings: [...audit.findings].sort((a, b) => cmp(`${a.severity}:${a.code}:${a.path ?? ""}`, `${b.severity}:${b.code}:${b.path ?? ""}`))
          .map(({ severity, code, path }) => ({ severity, code, ...(path === undefined ? {} : { path }) })),
      },
    })),
  });
  return { domains: sortedPacks.map(domainCard), skills: audited.map(({ card }) => card), digest };
};

const pageBytes = (domains: SkillCatalogDomain[], skills: SkillCatalogCard[]) => Buffer.byteLength(JSON.stringify({ domains, skills }), "utf8");

export const inspectSkillCatalog = async (input: InspectSkillCatalogInput = {}, options: SkillCatalogSourceOptions = {}): Promise<SkillCatalogPage> => {
  const snapshot = await loadSnapshot(options);
  const cursor = input.cursor === undefined ? undefined : validateCursor(readToken<CursorPayload>(input.cursor, "catalog-cursor.", "cursor"));
  const maxItems = pageLimit(input.maxItems, "maxItems", cursor?.maxItems ?? skillCatalogLimits.defaultMaxItems);
  const maxBytes = pageLimit(input.maxBytes, "maxBytes", cursor?.maxBytes ?? skillCatalogLimits.defaultMaxBytes);

  if (cursor && (maxItems !== cursor.maxItems || maxBytes !== cursor.maxBytes)) throw new SkillCatalogError("catalog-cursor-invalid", "Catalog page limits cannot change during a cursor chain.");
  if (cursor && input.expectedCatalogDigest === undefined) throw new SkillCatalogError("catalog-cursor-invalid", "expectedCatalogDigest is required with a catalog cursor.", { argument: "expectedCatalogDigest" });
  for (const exp of [input.expectedCatalogDigest !== undefined ? assertDigest(input.expectedCatalogDigest, "expectedCatalogDigest") : undefined, cursor?.catalogDigest]) {
    if (exp !== undefined && exp !== snapshot.digest) throw new SkillCatalogError("catalog-digest-mismatch", "The catalog changed; restart discovery from the first page.", { expectedCatalogDigest: exp, currentCatalogDigest: snapshot.digest });
  }

  const offset = cursor?.offset ?? 0, pageNumber = cursor?.page ?? 0;
  const previousPageDigest = cursor?.previousPageDigest ?? routerRecordDigest({ kind: "initial-catalog-page" });
  if (offset > snapshot.skills.length) throw new SkillCatalogError("catalog-cursor-invalid", "Catalog cursor points past the end of the catalog.");

  const domains = offset === 0 ? snapshot.domains : [];
  if (pageBytes(domains, []) > maxBytes) throw new SkillCatalogError("catalog-page-limit-too-small", "maxBytes is too small for the complete domain overview.", { argument: "maxBytes" });
  const selected: SkillCatalogCard[] = [];
  for (const skill of snapshot.skills.slice(offset)) {
    if (selected.length >= maxItems) break;
    if (pageBytes(domains, [...selected, skill]) > maxBytes) {
      if (!selected.length) throw new SkillCatalogError("catalog-page-limit-too-small", `maxBytes is too small for skill ${skill.skillId}.`, { argument: "maxBytes", skillId: skill.skillId });
      break;
    }
    selected.push(skill);
  }
  const end = offset + selected.length, complete = end === snapshot.skills.length;
  if (!complete && !selected.length) throw new SkillCatalogError("catalog-page-limit-too-small", "The catalog page limits cannot deliver the next skill card.");

  const chainDigest = routerRecordDigest({ catalogDigest: snapshot.digest, page: pageNumber + 1, offset, skillIds: selected.map(({ skillId }) => skillId), bytes: pageBytes(domains, selected), previousPageDigest });
  const issuedAt = catalogNow(options.now);
  return {
    ok: true, schemaVersion: skillCatalogSchemaVersion, catalogDigest: snapshot.digest, domains, skills: selected, complete,
    nextCursor: complete ? null : signToken("catalog-cursor.", { kind: "cursor", schemaVersion: skillCatalogSchemaVersion, catalogDigest: snapshot.digest, offset: end, page: pageNumber + 1, maxItems, maxBytes, previousPageDigest: chainDigest } satisfies CursorPayload),
    ...(complete && cursor !== undefined ? {
      catalogReceipt: signToken("catalog-receipt.", { kind: "receipt", schemaVersion: skillCatalogSchemaVersion, catalogDigest: snapshot.digest, page: pageNumber + 1, itemCount: end, chainDigest, issuedAt, expiresAt: issuedAt + skillCatalogLimits.receiptTtlMs } satisfies ReceiptPayload),
    } : {}),
  };
};

export const assertValidCatalogReceipt = (receipt: string, catalogDigest: string, options: CatalogReceiptValidationOptions = {}) => {
  const payload = validateReceipt(readToken<ReceiptPayload>(receipt, "catalog-receipt.", "receipt"));
  if (payload.catalogDigest !== assertDigest(catalogDigest, "catalogDigest")) {
    throw new SkillCatalogError("catalog-digest-mismatch", "Catalog receipt belongs to a different catalog digest.", { expectedCatalogDigest: payload.catalogDigest, currentCatalogDigest: catalogDigest });
  }
  if (options.expectedItemCount !== undefined && payload.itemCount !== options.expectedItemCount) {
    throw new SkillCatalogError("catalog-receipt-invalid", "Catalog receipt does not prove delivery of the complete catalog.", { expectedItemCount: options.expectedItemCount, receivedItemCount: payload.itemCount });
  }
  if (catalogNow(options.now) >= payload.expiresAt) throw new SkillCatalogError("catalog-receipt-invalid", "Catalog receipt has expired.");
  return payload;
};

export const isCatalogReceiptValid = (receipt: string, catalogDigest: string, options: CatalogReceiptValidationOptions = {}) => {
  try { assertValidCatalogReceipt(receipt, catalogDigest, options); return true; } catch { return false; }
};

export const buildSkillCatalog = async (options: SkillCatalogSourceOptions = {}) => loadSnapshot(options);

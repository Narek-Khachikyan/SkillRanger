import type { DomainOwnershipRuleV10, DomainOwnershipRuleV11, RequiredEvidenceKind, RequiredEvidenceRef, RequiredEvidenceSource } from "../domains/types.ts";
import { routerRecordDigest } from "./store.ts";
import type { CanonicalSkillRoutingDocument } from "./metadata.ts";
import {
  buildOwnerCanonicalAllowlists, coreCanonicalAllowlists, universalArtifactIds,
  type OwnerCanonicalAllowlists, type RoutingIntentMapping, type RoutingSignalKind, type RoutingVocabularyFile,
} from "./vocabulary/types.ts";
import type { LoadedRouterPack } from "./vocabulary/load.ts";
import { validateRoutingVocabulary, validateRoutingVocabularyRegistry, type ValidatedRoutingClaim, type ValidatedRoutingVocabulary } from "./vocabulary/validate.ts";
import { buildCanonicalBaselineEntries, compileRoutingVocabulary, type CompiledRoutingVocabulary, type OwnedRoutingVocabularyEntry } from "./vocabulary/match.ts";

export type NormalizedDomainOwnershipRule = { intent: string; primarySkill: string; supportingSkills: string[]; requiresEvidence: RequiredEvidenceRef[] };
export type DomainRoutingContext = { domainId: string; ownership: ReadonlyArray<NormalizedDomainOwnershipRule>; intentMappings: ReadonlyMap<string, RoutingIntentMapping> };
export type RoutingContext = {
  domains: ReadonlyMap<string, DomainRoutingContext>;
  ownerAllowlists: ReadonlyMap<`core:core` | `domain:${string}`, OwnerCanonicalAllowlists>;
  compiledVocabulary: CompiledRoutingVocabulary; creatableArtifactIds: ReadonlySet<string>;
  vocabularyDigest: string; routingRegistryDigest: string;
};

export class RoutingContextError extends Error {
  readonly reason: string;
  constructor(reason: string) { super(reason); this.reason = reason; }
}

const evidenceSourceOrder: RequiredEvidenceSource[] = ["prompt-exact", "prompt-normalized", "prompt-inferred"];
const kindOrder: RoutingSignalKind[] = ["domain", "action", "artifact", "intent", "technology", "quality", "constraint", "acceptance"];
const ALLOWLIST_FIELD: Record<RequiredEvidenceKind, keyof OwnerCanonicalAllowlists> = {
  domain: "domainIds", action: "actionIds", artifact: "artifactIds", intent: "intentIds",
  technology: "technologyIds", quality: "qualityIds", constraint: "constraintIds", acceptance: "acceptanceIds",
};
const allowlist = (owner: OwnerCanonicalAllowlists, kind: RequiredEvidenceKind): ReadonlySet<string> => owner[ALLOWLIST_FIELD[kind]];

const normalizeOwnership = (rules: ReadonlyArray<DomainOwnershipRuleV10 | DomainOwnershipRuleV11>, owner: OwnerCanonicalAllowlists): NormalizedDomainOwnershipRule[] =>
  rules.map((rule) => {
    const seen = new Map<string, RequiredEvidenceRef>();
    for (const ev of rule.requiresEvidence ?? []) {
      let norm: RequiredEvidenceRef;
      if (typeof ev === "string") {
        const kinds = kindOrder.filter((k) => allowlist(owner, k).has(ev));
        if (kinds.length !== 1) throw new RoutingContextError("domain-evidence-reference-invalid");
        norm = { kind: kinds[0], id: ev, allowedSources: ["prompt-exact", "prompt-normalized"] };
      } else {
        if (!allowlist(owner, ev.kind).has(ev.id) || !ev.allowedSources.length || ev.allowedSources.some((s) => !evidenceSourceOrder.includes(s))) {
          throw new RoutingContextError("domain-evidence-reference-invalid");
        }
        norm = { ...ev, allowedSources: evidenceSourceOrder.filter((s) => ev.allowedSources.includes(s)) };
      }
      const key = `${norm.kind}:${norm.id}`;
      const existing = seen.get(key);
      if (existing && existing.allowedSources.join(",") !== norm.allowedSources.join(",")) throw new RoutingContextError("domain-evidence-reference-invalid");
      seen.set(key, norm);
    }
    return {
      intent: rule.intent, primarySkill: rule.primarySkill, supportingSkills: [...rule.supportingSkills].sort(),
      requiresEvidence: [...seen.values()].sort((a, b) => `${a.kind}:${a.id}:${a.allowedSources.join(",")}`.localeCompare(`${b.kind}:${b.id}:${b.allowedSources.join(",")}`)),
    };
  }).sort((a, b) => `${a.intent}:${a.primarySkill}`.localeCompare(`${b.intent}:${b.primarySkill}`));

export const buildRoutingContext = (input: {
  packs: LoadedRouterPack[]; skills: CanonicalSkillRoutingDocument[]; coreVocabulary: RoutingVocabularyFile; baseRegistryDigest: string;
}): RoutingContext => {
  const ownerAllowlists = buildOwnerCanonicalAllowlists({
    core: coreCanonicalAllowlists(),
    domains: input.packs.map((pack) => ({
      domainId: pack.domainId,
      manifest: {
        schemaVersion: "1.0", id: pack.domainId, displayName: pack.domainId, version: "routing", coreApi: "routing",
        skillIdPrefix: `${pack.domainId}.`, capabilities: ["intent-routing"],
        artifacts: { intents: [], schemas: [], recipes: [], workflows: [], validators: [] },
        ownership: pack.ownership.map(({ intent, primarySkill, supportingSkills }) => ({ intent, primarySkill, supportingSkills: [...supportingSkills] })),
        routing: pack.routing,
      },
      skills: input.skills.filter(({ domains }) => domains.includes(pack.domainId)),
    })),
  });

  const skillIntentsFor = (domainId: string) => new Set(input.skills.filter(({ domains }) => domains.includes(domainId)).flatMap(({ canonical }) => canonical.intentTags));
  const validated: ValidatedRoutingVocabulary[] = [
    validateRoutingVocabulary({ vocabulary: input.coreVocabulary, ownerKey: "core:core", allowlists: ownerAllowlists.get("core:core")!, skillIntentIds: new Set() }),
  ];
  for (const pack of input.packs) {
    if (!pack.vocabulary) continue;
    const ownerKey = `domain:${pack.domainId}` as const;
    validated.push(validateRoutingVocabulary({
      vocabulary: pack.vocabulary, ownerKey, allowlists: ownerAllowlists.get(ownerKey)!,
      skillIntentIds: skillIntentsFor(pack.domainId), ...(pack.vocabularyBytes === undefined ? {} : { byteLength: pack.vocabularyBytes }),
    }));
  }
  for (const [ownerKey, allowlists] of ownerAllowlists) {
    const [kind, id] = ownerKey.split(":") as ["core" | "domain", string];
    if (kind === "domain" && id === "core") continue;
    const aliases = kind === "domain" ? input.packs.find(({ domainId }) => domainId === id)?.routing.aliases ?? [] : [];
    const vocabulary: RoutingVocabularyFile = {
      schemaVersion: "routing-vocabulary/1.0", owner: { kind, id },
      entries: buildCanonicalBaselineEntries({
        ownerId: id, claims: kindOrder.flatMap((k) => [...allowlist(allowlists, k)].sort().map((cid) => ({ kind: k, id: cid }))),
        ...(kind === "domain" ? { domainAliases: aliases } : {}),
      }).map(({ kind: k, id: cid, phrases, weight, priority }) => ({ kind: k, id: cid, locale: "mixed" as const, phrases, weight, priority })),
    };
    validated.push(validateRoutingVocabulary({ vocabulary, ownerKey, allowlists, skillIntentIds: skillIntentsFor(id), origin: "baseline" }));
  }

  const claims = validateRoutingVocabularyRegistry(validated);
  const creatableArtifactIds = new Set<string>(universalArtifactIds);
  validated.forEach(({ creatableArtifactIds: ids }) => ids.forEach((id) => creatableArtifactIds.add(id)));

  const domains = new Map<string, DomainRoutingContext>();
  for (const pack of input.packs) {
    const ownerKey = `domain:${pack.domainId}` as const;
    const source = validated.find(({ ownerKey: k, claims: sc }) => k === ownerKey && sc.some(({ origin }) => origin === "explicit"));
    domains.set(pack.domainId, {
      domainId: pack.domainId, ownership: normalizeOwnership(pack.ownership, ownerAllowlists.get(ownerKey)!),
      intentMappings: new Map([...(source?.intentMappings ?? [])].sort(([a], [b]) => a.localeCompare(b)).map(([signalId, ids]) => [signalId, { signalId, skillIntentIds: [...ids].sort() }])),
    });
  }

  const vocabularyDigest = routerRecordDigest({
    claims: claims.map(({ normalizedPhrase: phrase, exactPhrases, kind, id, ownerIds, locales, negativePhrases, weight, priority, origin }) => ({ phrase, exactPhrases, kind, id, ownerIds, locales, negativePhrases, weight, priority, origin })),
    intentMappings: [...domains].flatMap(([domainId, d]) => [...d.intentMappings.values()].map((m) => ({ domainId, ...m }))).sort((a, b) => `${a.domainId}:${a.signalId}`.localeCompare(`${b.domainId}:${b.signalId}`)),
    creatableArtifactIds: [...creatableArtifactIds].sort(),
  });
  const routingRegistryDigest = routerRecordDigest({
    baseRegistryDigest: input.baseRegistryDigest, vocabularyDigest,
    domains: input.packs.map((pack) => ({
      id: pack.domainId,
      routing: { aliases: [...pack.routing.aliases].sort(), intentTags: [...pack.routing.intentTags].sort(), artifactTypes: [...pack.routing.artifactTypes].sort(), technologyTags: [...pack.routing.technologyTags].sort(), projectTags: [...pack.routing.projectTags].sort() },
      ownership: domains.get(pack.domainId)?.ownership.map((r) => ({ ...r, supportingSkills: [...r.supportingSkills].sort(), requiresEvidence: r.requiresEvidence.map((e) => ({ ...e, allowedSources: [...e.allowedSources] })) })),
    })).sort((a, b) => a.id.localeCompare(b.id)),
  });

  const ownedEntries: OwnedRoutingVocabularyEntry[] = claims.map((c: ValidatedRoutingClaim) => ({
    kind: c.kind, id: c.id, phrases: c.exactPhrases, ...(c.negativePhrases.length ? { negativePhrases: c.negativePhrases } : {}),
    locales: c.locales, ownerIds: c.ownerIds, localeMultiplier: c.origin === "baseline" || c.locales.some((l) => l !== "mixed") ? 1 : 0.9,
    origin: c.origin, evidenceEligible: c.evidenceEligible, weight: c.weight, priority: c.priority,
  }));
  return { domains, ownerAllowlists, compiledVocabulary: compileRoutingVocabulary(ownedEntries), creatableArtifactIds, vocabularyDigest, routingRegistryDigest };
};

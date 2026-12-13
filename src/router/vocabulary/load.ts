import { readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { DomainOwnershipRuleV10, DomainOwnershipRuleV11, DomainPackManifest, DomainRoutingMetadata } from "../../domains/types.ts";
import type { BundledRouterPack } from "../../domains/registry.ts";
import type { RouterFixturePack } from "../fixtures.ts";
import type { RoutingVocabularyFile } from "./types.ts";
import { routingVocabularyLimits } from "./validate.ts";

export type LoadedRouterPack = {
  domainId: string;
  routing: DomainRoutingMetadata;
  ownership: ReadonlyArray<DomainOwnershipRuleV10 | DomainOwnershipRuleV11>;
  vocabulary?: RoutingVocabularyFile;
  vocabularyBytes?: number;
};

const inside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

export const loadDomainRoutingVocabulary = async (input: {
  root: string; manifest: DomainPackManifest;
}): Promise<{ vocabulary: RoutingVocabularyFile; bytes: number } | undefined> => {
  const relative = input.manifest.schemaVersion === "1.1" || input.manifest.schemaVersion === "1.2" ? input.manifest.artifacts.routingVocabulary : undefined;
  if (!relative) return undefined;
  if (path.isAbsolute(relative) || relative.replace(/\\/gu, "/").split("/").includes("..")) throw new Error("routing-vocabulary-path-invalid");
  const canonicalRoot = await realpath(input.root).catch(() => { throw new Error("routing-vocabulary-path-invalid"); });
  const canonicalTarget = await realpath(path.resolve(canonicalRoot, relative)).catch(() => { throw new Error("routing-vocabulary-path-invalid"); });
  if (!inside(canonicalRoot, canonicalTarget)) throw new Error("routing-vocabulary-path-invalid");
  const meta = await stat(canonicalTarget).catch(() => undefined);
  if (!meta?.isFile()) throw new Error("routing-vocabulary-path-invalid");
  if (meta.size > routingVocabularyLimits.maxFileBytes) throw new Error("routing-vocabulary-limit-exceeded");
  const bytes = await readFile(canonicalTarget);
  if (bytes.byteLength > routingVocabularyLimits.maxFileBytes) throw new Error("routing-vocabulary-limit-exceeded");
  try { return { vocabulary: JSON.parse(bytes.toString("utf8")) as RoutingVocabularyFile, bytes: bytes.byteLength }; }
  catch { throw new Error("routing-vocabulary-invalid"); }
};

export const loadBundledRoutingPacks = async (packs: BundledRouterPack[]): Promise<LoadedRouterPack[]> => Promise.all(
  packs.map(async (pack) => {
    const loaded = await loadDomainRoutingVocabulary({ root: pack.root, manifest: pack });
    return { domainId: pack.id, routing: pack.routing, ownership: pack.ownership, ...(loaded ? { vocabulary: loaded.vocabulary, vocabularyBytes: loaded.bytes } : {}) };
  }),
);

export const adaptFixtureRoutingPacks = (packs: RouterFixturePack[]): LoadedRouterPack[] => packs.map((pack) => ({
  domainId: pack.domain.id,
  routing: pack.domain.routing,
  ownership: pack.schemaVersion === "router-fixture-pack/1.1" ? pack.domain.ownership ?? [] : [],
  ...(pack.schemaVersion === "router-fixture-pack/1.1" && pack.vocabulary ? { vocabulary: pack.vocabulary } : {}),
}));

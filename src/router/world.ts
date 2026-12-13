import { loadBundledRouterPacks, type BundledRouterPack } from "../domains/registry.ts";
import "../domains/bundled.ts";
import { defaultDomainsRoot } from "../paths.ts";
import { loadLocalRegistry } from "../registry/index.ts";
import type { InstalledSkill, RegistrySkill } from "../types.ts";
import type { TaskAnalyzerDomainMetadata } from "./analyzer.ts";
import type { RouterSkillMetadata } from "./composer.ts";
import { buildRoutingContext, type RoutingContext } from "./context.ts";
import { loadRouterFixturePacks } from "./fixtures.ts";
import { canonicalSkillRoutingDocument } from "./metadata.ts";
import { buildRouterSkillMetadata } from "./skill-metadata.ts";
import { routerRecordDigest } from "./store.ts";
import { coreRoutingVocabulary } from "./vocabulary/core.ts";
import { adaptFixtureRoutingPacks, loadBundledRoutingPacks, type LoadedRouterPack } from "./vocabulary/load.ts";

export type RoutingWorldRegistry =
  | { kind: "bundled"; root: string }
  | { kind: "replace"; root: string }
  | { kind: "test-fixture"; root: string }
  | { kind: "merge"; root: string; fixtureRoot: string };

export type RoutingWorldInput = {
  registry: RoutingWorldRegistry;
  domainsRoot?: string;
  projectRoot: string;
  targetAgent: string;
  skillInputs: Record<string, Record<string, unknown>>;
  intent?: string;
  installed: InstalledSkill[];
};

export type RoutingWorldSkill = RouterSkillMetadata & { skill?: RegistrySkill; installedRoot?: string; entry?: InstalledSkill };
export type RoutingWorld = {
  skills: RoutingWorldSkill[];
  domains: TaskAnalyzerDomainMetadata[];
  routingPacks: LoadedRouterPack[];
  routingContext: RoutingContext;
};

const toDomainMeta = (d: { id: string; targetSurface?: string; routing: BundledRouterPack["routing"] }): TaskAnalyzerDomainMetadata => ({
  id: d.id, ...(d.targetSurface ? { targetSurface: d.targetSurface } : {}), routing: d.routing,
});

export const loadRoutingWorld = async (input: RoutingWorldInput): Promise<RoutingWorld> => {
  const replace = input.registry.kind === "replace" || input.registry.kind === "test-fixture";
  const merge = input.registry.kind === "merge";
  const fixtureRoot = input.registry.kind === "merge" ? input.registry.fixtureRoot : input.registry.root;
  const fixturePacks = replace || merge ? await loadRouterFixturePacks(fixtureRoot) : [];
  const bundledPacks = replace ? [] : await loadBundledRouterPacks(input.domainsRoot ?? defaultDomainsRoot);
  const fixtureDomainIds = new Set(fixturePacks.map((p) => p.domain.id));
  const fixtureSkillIds = new Set(fixturePacks.flatMap((p) => p.skills.map((s) => s.id)));
  const bundledSel = merge ? bundledPacks.filter((p) => !fixtureDomainIds.has(p.id)) : bundledPacks;
  const fixtureSel = replace || merge ? fixturePacks : [];
  const domains = [...bundledSel.map(toDomainMeta), ...fixtureSel.map((p) => toDomainMeta(p.domain))];

  const registrySkills = replace ? [] : await loadLocalRegistry(input.registry.root);
  const installedIds = new Set(input.installed.map((e) => e.skillId));
  const common = { projectRoot: input.projectRoot, targetAgent: input.targetAgent, inputs: input.skillInputs, intent: input.intent };
  const fixtureMetadata = replace || merge
    ? (await Promise.all(fixturePacks.flatMap((p) => p.skills.map((skill) => buildRouterSkillMetadata({
      ...common, source: { kind: "fixture", skill, installed: merge && installedIds.has(skill.id) },
    }))))).map((b) => b!.metadata)
    : [];
  const builtRegistry = await Promise.all(registrySkills.map((skill) =>
    buildRouterSkillMetadata({ ...common, source: { kind: "registry", skill }, installed: input.installed })));
  const registryMetadata: RoutingWorldSkill[] = builtRegistry.flatMap((built, i) => built ? [{
    ...built.metadata, skill: registrySkills[i],
    ...(built.installedRoot !== undefined ? { installedRoot: built.installedRoot } : {}),
    ...(built.entry !== undefined ? { entry: built.entry } : {}),
  }] : []);

  const skills = merge
    ? [...registryMetadata.filter((s) => !fixtureSkillIds.has(s.id) && !s.domains?.some((d) => fixtureDomainIds.has(d))), ...fixtureMetadata]
    : [...registryMetadata, ...fixtureMetadata];
  const routingPacks: LoadedRouterPack[] = [...(await loadBundledRoutingPacks(bundledSel)), ...adaptFixtureRoutingPacks(fixtureSel)];
  const routingContext = buildRoutingContext({
    packs: routingPacks, skills: skills.map(canonicalSkillRoutingDocument),
    coreVocabulary: coreRoutingVocabulary, baseRegistryDigest: routerRecordDigest(skills),
  });
  return { skills, domains, routingPacks, routingContext };
};

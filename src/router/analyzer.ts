import type { ProjectFingerprint } from "../types.ts";
import type { RoutingContext } from "./context.ts";
import { buildCanonicalRequirements, routingSignalDigest, type CanonicalRequirement, type InternalRoutingSignal } from "./requirements.ts";
import { inferRequestFrameActions } from "./request-frame.ts";
import { resolveTaskSegments } from "./resolver.ts";
import { segmentAnalyzedTask } from "./segmentation.ts";
import { matchRoutingVocabulary, type MatchedRoutingSignal } from "./vocabulary/match.ts";
import { normalizeRoutingText } from "./vocabulary/normalize.ts";
import type { RouterSkillRole, TaskAction, TaskLocale, TaskProfile, TaskSignalEvidence } from "./types.ts";

export type TaskAnalyzerDomainMetadata = {
  id: string; targetSurface?: string;
  routing: { aliases: string[]; intentTags: string[]; artifactTypes: string[]; technologyTags: string[]; projectTags: string[] };
};
export type TaskAnalyzerSkillMetadata = {
  domains: string[]; roles?: RouterSkillRole[]; actions: TaskAction[]; artifactTypes: string[];
  intentTags: string[]; technologyTags: string[]; qualityGoals: string[]; environmentSignals?: string[];
};
export type AnalyzeTaskInput = {
  prompt: string; domains: TaskAnalyzerDomainMetadata[]; skills: TaskAnalyzerSkillMetadata[];
  fingerprint?: ProjectFingerprint; routingContext: RoutingContext; semanticSignals?: MatchedRoutingSignal[];
};
export type TaskAnalysisResult = {
  profile: TaskProfile; warnings: string[]; routingIntentTags: string[];
  requirements: CanonicalRequirement[]; matchedSignals: MatchedRoutingSignal[]; signalDigest: string;
};

const signalKindOrder = ["domain", "action", "artifact", "intent", "technology", "quality", "constraint", "acceptance"] as const;
const AGENTS_MD_RE = /agents\.md|agent instructions|agent context|coding agent guidance|инструкции для агента|контекст агента/i;
const canonical = (v: string) => v.normalize("NFKC").toLocaleLowerCase("und").replaceAll("ё", "е");
const unique = <T>(items: T[], key: (item: T) => string) => {
  const seen = new Set<string>();
  return items.filter((item) => { const k = key(item); return seen.has(k) ? false : (seen.add(k), true); });
};
const detectLocale = (src: string): TaskLocale => {
  const en = /\p{Script=Latin}/u.test(src), ru = /\p{Script=Cyrillic}/u.test(src);
  return en && ru ? "mixed" : ru ? "ru" : en ? "en" : "unknown";
};
const idsInOrder = (signals: Array<Pick<MatchedRoutingSignal, "kind" | "id" | "start">>, kind: MatchedRoutingSignal["kind"]) =>
  unique(signals.filter((s) => s.kind === kind).sort((a, b) => a.start - b.start || a.id.localeCompare(b.id)), ({ id }) => id).map(({ id }) => id);
const compareSignals = (a: MatchedRoutingSignal, b: MatchedRoutingSignal) =>
  a.start - b.start || a.end - b.end || signalKindOrder.indexOf(a.kind) - signalKindOrder.indexOf(b.kind) || a.id.localeCompare(b.id);

const fingerprintSignals = (fp: ProjectFingerprint | undefined, domains: TaskAnalyzerDomainMetadata[], context: RoutingContext): InternalRoutingSignal[] => {
  if (!fp) return [];
  const names = [...fp.languages, ...fp.frameworks, ...fp.testing, ...fp.infrastructure, ...fp.tags.map((name) => ({ name, confidence: 0.5 }))]
    .map(({ name, confidence }) => ({ name: canonical(name), confidence }));
  const techOwners = new Map<string, string[]>();
  for (const [key, allowlists] of context.ownerAllowlists) {
    if (!key.startsWith("domain:")) continue;
    for (const id of allowlists.technologyIds) techOwners.set(id, [...(techOwners.get(id) ?? []), key.slice(7)]);
  }
  return [
    ...[...techOwners].flatMap(([id, ownerIds]): InternalRoutingSignal[] => {
      const m = names.filter(({ name }) => name === canonical(id));
      return m.length ? [{ kind: "technology", id, source: "fingerprint", evidenceEligible: false, ownerIds: [...new Set(ownerIds)].sort(), confidence: Math.max(...m.map((x) => x.confidence)) }] : [];
    }),
    ...domains.flatMap((d): InternalRoutingSignal[] => {
      const m = names.filter(({ name }) => d.routing.projectTags.some((tag) => canonical(tag) === name));
      return m.length ? [{ kind: "domain", id: d.id, source: "fingerprint", evidenceEligible: false, ownerIds: [d.id], confidence: Math.max(...m.map((x) => x.confidence)) }] : [];
    }),
  ];
};

const hasUnknownTechnology = (source: string, signals: MatchedRoutingSignal[]) => {
  const m = /(?:\busing\b|\bwith\b|\bна\b|\bиспользуя\b)\s+([\p{L}\p{N}][\p{L}\p{N}._+-]*)/iu.exec(source);
  return Boolean(m && !/^(?:the|a|an|без|no)$/iu.test(m[1]) && !signals.some(({ kind, id }) => kind === "technology" && canonical(id) === canonical(m[1])));
};

export const analyzeTask = ({ prompt, domains, skills, fingerprint, routingContext, semanticSignals = [] }: AnalyzeTaskInput): TaskAnalysisResult => {
  const text = normalizeRoutingText(prompt);
  const matched = matchRoutingVocabulary({ text, vocabulary: routingContext.compiledVocabulary });
  const inferred = inferRequestFrameActions({ text, matchedSignals: matched.signals, suppressions: matched.suppressions, creatableArtifactIds: routingContext.creatableArtifactIds });
  const directSignals = [...matched.signals, ...inferred].sort(compareSignals);
  const matchedSignals = [...directSignals, ...semanticSignals].sort((a, b) => compareSignals(a, b) || a.source.localeCompare(b.source));
  const fpContext = fingerprintSignals(fingerprint, domains, routingContext);
  const internalSignals: InternalRoutingSignal[] = [...matchedSignals, ...fpContext].map(({ kind, id, source, evidenceEligible, ownerIds, confidence }) => ({ kind, id, source, evidenceEligible, ownerIds: [...ownerIds], confidence }));
  const requirements = buildCanonicalRequirements(internalSignals);

  const promptDomains = domains.flatMap((d) => {
    const rel = directSignals.filter((s) =>
      (s.kind === "domain" && s.id === d.id) || (s.kind === "artifact" && d.routing.artifactTypes.includes(s.id)) ||
      (s.kind === "technology" && d.routing.technologyTags.includes(s.id)) || (s.kind === "intent" && d.routing.intentTags.includes(s.id)));
    return rel.length ? [{ id: d.id, index: Math.min(...rel.map((s) => s.start)) }] : [];
  }).sort((a, b) => a.index - b.index || a.id.localeCompare(b.id));
  const hostDomains = domains.flatMap((d) => {
    const rel = semanticSignals.filter((s) => s.kind !== "action" && ((s.kind === "domain" && s.id === d.id) || s.ownerIds.includes(d.id)));
    return rel.length ? [{ id: d.id, confidence: Math.max(...rel.map((s) => s.confidence)) }] : [];
  });
  const projectDomains = fpContext.filter(({ kind }) => kind === "domain").map(({ id }) => id);
  const domainIds = unique([...promptDomains.map((d) => d.id), ...hostDomains.map((d) => d.id), ...projectDomains], (id) => id);

  const actions = idsInOrder(matchedSignals, "action") as TaskAction[];
  const artifacts = idsInOrder(matchedSignals, "artifact");
  const technologies = unique([...idsInOrder(matchedSignals, "technology"), ...fpContext.filter(({ kind }) => kind === "technology").map(({ id }) => id)], (id) => id);
  const qualityGoals = idsInOrder(matchedSignals, "quality");
  const routingIntentTags = unique([
    ...matchedSignals.filter(({ kind }) => kind === "intent").flatMap((s) => [s.id, ...s.ownerIds.flatMap((o) => routingContext.domains.get(o)?.intentMappings.get(s.id)?.skillIntentIds ?? [])]),
    ...(AGENTS_MD_RE.test(prompt) ? ["agents-md-bootstrap"] : []),
  ], (id) => id).sort();

  const profileEvidence = unique<TaskSignalEvidence>([
    ...matchedSignals.flatMap((s): TaskSignalEvidence[] => s.kind === "intent" ? [] : [{ source: s.source === "host-semantic" ? "config" : "prompt", kind: s.kind, id: s.id }]),
    ...fpContext.flatMap((s): TaskSignalEvidence[] => s.kind === "technology" || s.kind === "domain" ? [{ source: "fingerprint", kind: s.kind, id: s.id }] : []),
    ...promptDomains.map(({ id }): TaskSignalEvidence => ({ source: "prompt", kind: "domain", id })),
    ...hostDomains.map(({ id }): TaskSignalEvidence => ({ source: "config", kind: "domain", id })),
  ], (e) => `${e.source}:${e.kind}:${e.id}`);

  const profile: TaskProfile = {
    schemaVersion: "task-profile/1.0", normalizedGoal: [...actions, ...artifacts, ...technologies, ...qualityGoals].join(" "),
    locale: detectLocale(prompt), actions, artifactTypes: artifacts, technologies,
    constraints: idsInOrder(matchedSignals, "constraint"), qualityGoals, acceptanceCriteria: idsInOrder(matchedSignals, "acceptance"),
    domains: domainIds.map((id, i) => {
      const pMatch = promptDomains.some((c) => c.id === id), hMatch = hostDomains.find((c) => c.id === id), fpMatch = projectDomains.includes(id);
      return {
        id, confidence: pMatch && fpMatch ? 1 : pMatch ? 0.7 : hMatch?.confidence ?? 0.45,
        role: i === 0 ? "primary" : "supporting", available: domains.some((d) => d.id === id),
        reasons: [`domain-match:${id}`, ...(fpMatch ? [`environment-match:${id}`] : [])],
        evidence: profileEvidence.filter((e) => e.kind === "domain" && e.id === id),
      };
    }),
    subtasks: [], evidence: profileEvidence,
  };
  profile.subtasks = resolveTaskSegments({
    segments: segmentAnalyzedTask({ text, signals: directSignals, requirements, context: routingContext }),
    profile, domains, skills, fingerprint, availableDomainIds: domains.map(({ id }) => id),
  });
  return {
    profile, warnings: hasUnknownTechnology(text.normalized, matchedSignals) ? ["unclassified-technology-signal"] : [],
    routingIntentTags, requirements, matchedSignals, signalDigest: routingSignalDigest(internalSignals),
  };
};

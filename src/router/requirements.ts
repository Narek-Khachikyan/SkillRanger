import { routerRecordDigest } from "./store.ts";
import type { RoutingSignalKind } from "./vocabulary/types.ts";

export type CanonicalRequirementKind = "action" | "artifact" | "intent" | "technology" | "quality";
export type CanonicalRequirementSource = "prompt-exact" | "prompt-normalized" | "prompt-inferred" | "host-semantic" | "fingerprint";

export type CanonicalRequirement = {
  kind: CanonicalRequirementKind; id: string; confidence: number; baseWeight: number;
  sources: CanonicalRequirementSource[]; requirementClass: "explicit" | "inferred" | "context";
};
export type InternalRoutingSignal = {
  kind: RoutingSignalKind; id: string; source: CanonicalRequirementSource;
  evidenceEligible: boolean; ownerIds: string[]; confidence: number;
};

const sourceOrder: CanonicalRequirementSource[] = ["prompt-exact", "prompt-normalized", "prompt-inferred", "host-semantic", "fingerprint"];
const kindOrder: RoutingSignalKind[] = ["domain", "action", "artifact", "intent", "technology", "quality", "constraint", "acceptance"];
const weights: Record<CanonicalRequirementKind, number> = { intent: 3, artifact: 2, quality: 1.5, action: 1, technology: 1 };
const requirementKinds = new Set<string>(Object.keys(weights));
const rounded = (v: number) => Math.round(v * 1_000) / 1_000;

export const buildCanonicalRequirements = (signals: InternalRoutingSignal[]): CanonicalRequirement[] => {
  const grouped = new Map<string, InternalRoutingSignal[]>();
  for (const s of signals) {
    if (!requirementKinds.has(s.kind)) continue;
    const k = `${s.kind}\0${s.id}`;
    grouped.set(k, [...(grouped.get(k) ?? []), s]);
  }
  return [...grouped.values()].map((g) => {
    const explicit = g.filter(({ source }) => source === "prompt-exact" || source === "prompt-normalized");
    const inferred = g.filter(({ source }) => source === "prompt-inferred");
    const winning = explicit.length ? explicit : inferred.length ? inferred : g;
    const kind = g[0].kind as CanonicalRequirementKind;
    return {
      kind, id: g[0].id, confidence: rounded(Math.max(...winning.map((s) => s.confidence))), baseWeight: weights[kind],
      sources: sourceOrder.filter((src) => g.some((s) => s.source === src)),
      requirementClass: explicit.length ? "explicit" as const : inferred.length ? "inferred" as const : "context" as const,
    };
  }).sort((a, b) => kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.id.localeCompare(b.id));
};

export const routingSignalDigest = (signals: InternalRoutingSignal[]) => {
  const grouped = new Map<string, InternalRoutingSignal[]>();
  for (const s of signals) {
    const k = `${s.kind}\0${s.id}\0${s.source}\0${s.evidenceEligible}`;
    grouped.set(k, [...(grouped.get(k) ?? []), s]);
  }
  const projection = [...grouped.values()].map((g) => ({
    kind: g[0].kind, id: g[0].id, source: g[0].source, evidenceEligible: g[0].evidenceEligible,
    ownerIds: [...new Set(g.flatMap((s) => s.ownerIds))].sort(),
    confidence: rounded(Math.max(...g.map((s) => s.confidence))),
  })).sort((a, b) =>
    kindOrder.indexOf(a.kind) - kindOrder.indexOf(b.kind) || a.id.localeCompare(b.id) ||
    sourceOrder.indexOf(a.source) - sourceOrder.indexOf(b.source) || Number(a.evidenceEligible) - Number(b.evidenceEligible) ||
    a.ownerIds.join(",").localeCompare(b.ownerIds.join(",")) || a.confidence - b.confidence);
  return routerRecordDigest(projection);
};

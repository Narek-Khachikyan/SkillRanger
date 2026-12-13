import type { ProjectFingerprint } from "../types.ts";
import type { SkillCatalogSnapshot } from "./catalog.ts";
import { defaultRouterLimits, type RouterLimits } from "./composer.ts";
import type { ContinuationAnswer } from "./continuation.ts";
import { RouterPrepareError } from "./errors.ts";
import { runRoutingPipeline, type RoutingPipelineDecision } from "./pipeline.ts";
import type { RoutingProposalInput } from "./routing-proposal.ts";
import type { SemanticHintsInput, TriggerParseResult } from "./types.ts";
import type { RoutingWorld } from "./world.ts";
import { canonical, isCanonicalId } from "./canonical.ts";

export const normalizeCapabilities = (capabilities: string[] = []): string[] => {
  const values = [canonical("filesystem"), ...capabilities.map(canonical).filter((id) => id !== "filesystem")];
  if (values.some((v) => !isCanonicalId(v)) || new Set(values).size !== values.length) {
    throw new RouterPrepareError("capability-invalid", "Capabilities must be unique canonical IDs.");
  }
  return values.sort();
};

export type RoutingEntryInput = {
  world: RoutingWorld;
  fingerprint: ProjectFingerprint;
  trigger: Extract<TriggerParseResult, { activated: true }>;
  activation: { mode: "explicit" | "direct" };
  targetAgent: string;
  strict: boolean;
  capabilities: string[];
  routingDate: string;
  limits?: RouterLimits;
  catalog?: SkillCatalogSnapshot;
  routingProposal?: RoutingProposalInput;
  semanticHints?: SemanticHintsInput;
  answers?: ContinuationAnswer[];
};

export const runRoutingEntry = (input: RoutingEntryInput): RoutingPipelineDecision => runRoutingPipeline({
  trigger: input.trigger,
  activation: input.activation,
  skills: input.world.skills,
  domains: input.world.domains,
  fingerprint: input.fingerprint,
  routingContext: input.world.routingContext,
  targetAgent: input.targetAgent,
  strict: input.strict,
  capabilities: normalizeCapabilities(input.capabilities),
  routingDate: input.routingDate,
  limits: input.limits ?? defaultRouterLimits,
  ...(input.catalog !== undefined ? { catalog: input.catalog } : {}),
  ...(input.routingProposal !== undefined ? { routingProposal: input.routingProposal } : {}),
  ...(input.semanticHints !== undefined ? { semanticHints: input.semanticHints } : {}),
  ...(input.answers !== undefined ? { answers: input.answers } : {}),
});

import type { RoutingPipelineOutcome } from "../../router/pipeline.ts";
import type { ProjectFingerprint } from "../../types.ts";
import { canonical as canonicalSkillId, skillIndexById } from "../../router/canonical.ts";

export { canonicalSkillId, skillIndexById };

export const emptyFingerprint = (root: string): ProjectFingerprint => ({
  schemaVersion: "1.0",
  root,
  projectTypes: [], languages: [], frameworks: [], styling: [], testing: [], infrastructure: [], dependencies: [],
  agentContext: {
    agentsMd: { present: false, paths: [] }, codexSkills: { present: false, paths: [] }, claudeSkills: { present: false, paths: [] },
  },
  signals: [], tags: [], warnings: [],
});

export const publicOutcomeStatus = (status: RoutingPipelineOutcome["status"]): string =>
  status === "strict-requirements-unmet" ? "strict_requirements_unmet" : status;

export const privacyCanariesFor = (prompt: string) => [...new Set([
  ...(prompt.match(/SECRET_[A-Z0-9_]+/g) ?? []),
  ...(prompt.match(/https?:\/\/[^\s]+/g) ?? []).map((value) => value.replace(/[.,;!?]+$/, "")),
])];

export const privacyLeakageCountFor = (prompt: string, serialized: string): number =>
  privacyCanariesFor(prompt).filter((canary) => serialized.includes(canary)).length;

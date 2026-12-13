import { getDomainPack } from "../domains/registry.ts";
import { PersistedRunReadError, persistedRunRuntime, readPersistedRun } from "../runtime/persisted-run.ts";
import type { Recommendation } from "../types.ts";
import { isCoreDomainSkill } from "./metadata.ts";
import { createSkillRun, reduceSkillRun } from "../runtime/skill-run/reducer.ts";
import { SkillRunStore, type SkillRun } from "../runtime/skill-run/index.ts";
import { StrictSkillRunStore, readNextStrictChunk, type SkillRunV2 } from "../runtime/strict/index.ts";
import { RouterSourceReader, type RouterSourceReaderOptions } from "./reader.ts";
import { RouterStore, RouterStoreError, routerRecordDigest } from "./store.ts";
import { RouterPrepareError } from "./errors.ts";
import type { PrepareTaskCommon, PrepareTaskResult, PreparedSelections, RuntimeClarificationSummary } from "./types.ts";

const allSelections = (s: PreparedSelections) => [s.primary, ...s.environment, ...s.companions, ...s.verification, ...s.agentContext];

const recommendationsFor = (selections: PreparedSelections) => allSelections(selections).map((s) => ({
  skillId: s.skillId, displayName: s.displayName,
  role: s.role === "primary" ? "primary" as const : "companion" as const,
  score: s.score, reasons: s.reasons, riskLevel: "low" as const,
  verification: { status: s.verificationStatus === "guidance-only" ? "unverified" as const : "ready" as const, missingCapabilities: [] },
  scoreBreakdown: { stackMatch: 0, userIntentMatch: 0, qualityScore: 0, effectiveQualityScore: 0, securityScore: 0, freshnessScore: 0, compatibilityScore: 1, duplicatePenalty: 0, evaluationPenalty: 0, laneAdjustment: 0, skillAdjustment: 0, finalScore: s.score },
})) as unknown as Recommendation[];

export type LifecyclePayloadInput = {
  runtimeRunId: string; domain: string; targetAgent: string; prompt: string;
  rawPrompt?: string; policyIntent?: string; profile: PrepareTaskCommon["taskProfile"];
  selections: PrepareTaskResult & { status: "prepared" }; rawIntentPersistence?: boolean;
  coreOutputContracts: Record<string, string[]>;
};

const createLifecyclePayload = async (input: LifecyclePayloadInput): Promise<{ payload: SkillRun; runtimeClarification?: RuntimeClarificationSummary }> => {
  const pack = getDomainPack(input.domain);
  const policy = pack?.runPolicy?.evaluate({ intent: input.policyIntent ?? input.prompt, recommendations: recommendationsFor(input.selections.selections) });
  const selectedSkills = allSelections(input.selections.selections).map((s) => ({
    skillId: s.skillId, role: s.role === "primary" ? "primary" as const : "companion" as const,
    version: s.version, checksum: s.packageChecksum, mandatory: true,
  }));
  const selectedIds = new Set(selectedSkills.map(({ skillId }) => skillId));
  const phaseEntries = (policy?.artifacts?.phasePlan as { entries?: Array<{ status: string; ownerSkillId: string; phase: string }> } | undefined)?.entries;
  const missingOwners = phaseEntries?.filter(({ status, ownerSkillId }) => status === "required" && !selectedIds.has(ownerSkillId)) ?? [];
  if (missingOwners.length) {
    throw new RouterPrepareError("routing-integrity", `Required phase owners are not selected: ${missingOwners.map(({ phase, ownerSkillId }) => `${phase}:${ownerSkillId}`).join(",")}.`);
  }

  const basePolicy = policy ?? {
    lifecycleRequired: true, mandatorySkillIds: selectedSkills.map(({ skillId }) => skillId),
    clarification: { required: false, questions: [] }, verificationRequired: false,
  };
  const contractedPolicy = Object.keys(input.coreOutputContracts).length
    ? { ...basePolicy, artifacts: { ...(basePolicy.artifacts ?? {}), coreOutputContracts: input.coreOutputContracts } }
    : basePolicy;
  const created = createSkillRun({
    runId: input.runtimeRunId, domain: input.domain, targetAgent: input.targetAgent, locale: input.profile.locale,
    intent: { sha256: routerRecordDigest(input.profile.normalizedGoal), normalizedGoal: input.profile.normalizedGoal, ...(input.rawIntentPersistence ? { raw: input.rawPrompt ?? input.prompt } : {}) },
    policy: contractedPolicy,
  });
  return {
    payload: reduceSkillRun(created, { type: "select-skills", skills: selectedSkills }),
    ...(contractedPolicy.clarification.required ? { runtimeClarification: { questions: contractedPolicy.clarification.questions } } : {}),
  };
};

export type RouterRuntimeBridgeStore = {
  read(runId: string): Promise<unknown | undefined>;
  create(runId: string, value: unknown): Promise<void>;
  replace(runId: string, value: unknown): Promise<void>;
};

export interface RouterRuntimeBridge {
  createLifecyclePayload(input: LifecyclePayloadInput): Promise<{ payload: SkillRun; runtimeClarification?: RuntimeClarificationSummary }>;
  createRuntimeStore(): RouterRuntimeBridgeStore;
  createReader(store?: RouterStore, options?: RouterSourceReaderOptions): RouterSourceReader;
}

export const createRouterRuntimeBridge = (projectRoot: string, registryRoot: string): RouterRuntimeBridge => ({
  createLifecyclePayload,
  createRuntimeStore: () => ({
    async read(runId: string) {
      try { return (await readPersistedRun(projectRoot, runId)).run as unknown; } catch (e) {
        if (e instanceof PersistedRunReadError && e.code === "run-not-found") return undefined;
        throw e;
      }
    },
    async create(runId: string, value: unknown) {
      if (persistedRunRuntime(value) === "strict-v2") await new StrictSkillRunStore(projectRoot).create(value as SkillRunV2);
      else await new SkillRunStore(projectRoot).create(value as SkillRun);
      if ((value as { runId?: string }).runId !== runId) throw new RouterPrepareError("routing-integrity", "Runtime ID does not match the preallocated journal ID.");
    },
    async replace(runId: string, value: unknown) {
      if (persistedRunRuntime(value) === "strict-v2") await new StrictSkillRunStore(projectRoot).replace(runId, value as SkillRunV2);
      else await new SkillRunStore(projectRoot).replace(runId, value as SkillRun);
    },
  }),
  createReader: (store, options) => new RouterSourceReader(projectRoot, store ?? new RouterStore(projectRoot), { bundledRegistryRoot: registryRoot, ...options }),
});

export const createRuntimeBridgedRouterReader = (projectRoot: string, registryRoot: string) => {
  const bridge = createRouterRuntimeBridge(projectRoot, registryRoot);
  const runtime = bridge.createRuntimeStore();
  return bridge.createReader(new RouterStore(projectRoot, { runtime }), {
    prepareMandatorySkillComplete: async ({ run, skillId, packageChecksum }) => {
      const existing = await runtime.read(run.runtime.runId);
      if (!existing) throw new RouterStoreError("run-not-found", `Runtime run not found: ${run.runtime.runId}`);
      if (run.runtime.kind === "lifecycle-v1") {
        const current = existing as SkillRun;
        const next = { ...reduceSkillRun(current, { type: "record-skill-read", skillId, checksum: packageChecksum, source: "content-delivered" }), revision: current.revision + 1 };
        return { runtime, runtimePayload: next, applyRuntime: async () => { await runtime.replace(run.runtime.runId, next); } };
      }
      let next = existing as SkillRunV2;
      if (!next.skillLedgers.some(({ skillId: id }) => id === skillId)) {
        if (run.selections.agentContext.some(({ skillId: id, domains }) => id === skillId && isCoreDomainSkill(domains))) {
          return { runtime, runtimePayload: next, applyRuntime: async () => {} };
        }
        throw new RouterStoreError("run-integrity", `Unknown strict skill: ${skillId}`);
      }
      for (let l = next.skillLedgers.find((x) => x.skillId === skillId); l && l.readReceipts.length !== l.contentChunks.length; l = next.skillLedgers.find((x) => x.skillId === skillId)) {
        next = readNextStrictChunk(next, skillId).run;
      }
      return { runtime, runtimePayload: next, applyRuntime: async () => { await runtime.replace(run.runtime.runId, next); } };
    },
  });
};

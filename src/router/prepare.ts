import { randomUUID } from "node:crypto";
import { loadRouterConfig, type RouterConfig } from "../config/index.ts";
import { agents } from "../installers/agents.ts";
import { defaultDomainsRoot } from "../paths.ts";
import { readLockfile } from "../lockfile/index.ts";
import type { InstalledSkill, ProjectFingerprint, RegistrySkill } from "../types.ts";
import { scanProject } from "../scanner/index.ts";
import { RoutingContextError } from "./context.ts";
import { RoutingVocabularyValidationError } from "./vocabulary/validate.ts";
import { canonical, isCanonicalId } from "./canonical.ts";
import { createContinuationToken, validateContinuation, type ContinuationBinding } from "./continuation.ts";
import { parseTrigger } from "./trigger.ts";
import { buildSkillCatalog, SkillCatalogError } from "./catalog.ts";
import { computeSourcePackageChecksum, createSkillSourceSnapshots } from "./reader.ts";
import { RouterStore, routerRecordDigest } from "./store.ts";
import type { RoutingProposalProjection } from "./routing-proposal.ts";
import { loadRoutingWorld, type RoutingWorld } from "./world.ts";
import { routerAlgorithmVersion, RoutingPipelineError } from "./pipeline.ts";
import { createRouterRuntimeBridge } from "./runtime-bridge.ts";
import { RouterPrepareError } from "./errors.ts";
import { normalizeCapabilities, runRoutingEntry, type RoutingEntryInput } from "./entry.ts";
import type {
  DeterministicRoutingOutcome, DeterministicRoutingProjection, DomainCandidate,
  PrepareTaskCommon, PrepareTaskCoreInput, PrepareTaskResult, RoutingMode,
  RouterRun, RuntimeRunReference, RuntimeClarificationSummary, SkillSourceSnapshot,
} from "./types.ts";
import type { SkillRun } from "../runtime/skill-run/index.ts";
import { assertInstalledMatches, createPreparedStrictSkillRun } from "../runtime/strict/service.ts";
import { StrictSkillRunError, type SkillRunV2 } from "../runtime/strict/index.ts";
import { defaultRouterLimits, type RouterLimits, type RouterSkillMetadata } from "./composer.ts";

export { routerAlgorithmVersion } from "./pipeline.ts";
export { RouterPrepareError } from "./errors.ts";
export const deterministicRoutingKey = (projection: DeterministicRoutingProjection) => routerRecordDigest(projection);

type PreparedMetadata = RouterSkillMetadata & { skill: RegistrySkill; installedRoot?: string; entry?: InstalledSkill };

const routingFingerprintDigest = (fp: ProjectFingerprint) => routerRecordDigest({
  schemaVersion: fp.schemaVersion,
  ...(fp.packageManager ? { packageManager: { name: fp.packageManager.name, confidence: fp.packageManager.confidence } } : {}),
  projectTypes: fp.projectTypes.map(({ type, confidence }) => ({ type, confidence })),
  languages: fp.languages.map(({ name, confidence }) => ({ name, confidence })),
  frameworks: fp.frameworks.map(({ name, confidence }) => ({ name, confidence })),
  styling: fp.styling.map(({ name, confidence }) => ({ name, confidence })),
  testing: fp.testing.map(({ name, confidence, type }) => ({ name, confidence, ...(type ? { type } : {}) })),
  infrastructure: fp.infrastructure.map(({ name, confidence }) => ({ name, confidence })),
  dependencies: [...(fp.dependencies ?? [])].sort(),
  agentContext: { agentsMd: fp.agentContext.agentsMd.present, codexSkills: fp.agentContext.codexSkills.present, claudeSkills: fp.agentContext.claudeSkills.present },
  signals: [...fp.signals].sort(), tags: [...fp.tags].sort(), warnings: [...fp.warnings].sort(),
});

const requiredReadsFor = (inventory: SkillSourceSnapshot[]) =>
  inventory.flatMap((snap) => snap.files.filter(({ mandatory }) => mandatory).map((file) => ({ skillId: snap.skillId, file })))
    .map(({ skillId, file }, order) => ({ order, skillId, path: file.path, checksum: file.checksum, bytes: file.bytes, mandatory: true as const }));

const common = (input: {
  activation: PrepareTaskCommon["activation"]; profile: PrepareTaskCommon["taskProfile"];
  fingerprint: ProjectFingerprint; targetAgent: string; domains: DomainCandidate[];
  routingDate: string; registryDigest: string; configDigest: string; warnings: string[];
  strict: boolean; capabilities: string[]; signalDigest: string; vocabularyDigest: string;
  semanticHintsDigest: string; mode: RoutingMode; routingProposal?: RoutingProposalProjection;
  outcome: DeterministicRoutingOutcome;
}): PrepareTaskCommon => {
  const warnings = [...new Set(input.warnings)];
  const fp = input.fingerprint;
  const project = {
    displayRoot: ".", fingerprintDigest: routingFingerprintDigest(fp),
    projectTypes: fp.projectTypes.map(({ type }) => type),
    languages: fp.languages.map(({ name }) => name),
    frameworks: fp.frameworks.map(({ name }) => name),
  };
  return {
    ok: true, schemaVersion: "router-result/1.1", activation: input.activation, taskProfile: input.profile, project, warnings,
    routing: {
      mode: input.mode, targetAgent: input.targetAgent, domains: input.domains,
      deterministicKey: deterministicRoutingKey({
        routerAlgorithmVersion, routingDate: input.routingDate, activation: input.activation, mode: input.mode,
        targetAgent: input.targetAgent, strict: input.strict, capabilities: [...input.capabilities].sort(),
        taskProfile: input.profile, signalDigest: input.signalDigest, semanticHintsDigest: input.semanticHintsDigest,
        fingerprintDigest: project.fingerprintDigest, vocabularyDigest: input.vocabularyDigest,
        routingRegistryDigest: input.registryDigest, configDigest: input.configDigest,
        ...(input.routingProposal ? { routingProposalDigest: input.routingProposal.proposalDigest } : {}),
        domains: input.domains, outcome: input.outcome, warnings,
      }),
      routerAlgorithmVersion, routingDate: input.routingDate, registryDigest: input.registryDigest, configDigest: input.configDigest,
      ...(input.routingProposal ? { routingProposal: input.routingProposal } : {}),
    },
  };
};

export const prepareTask = async (input: PrepareTaskCoreInput, options: { domainsRoot?: string } = {}): Promise<PrepareTaskResult> => {
  const domainsRoot = options.domainsRoot ?? defaultDomainsRoot;
  let configResult;
  try { configResult = await loadRouterConfig(input.projectRoot); } catch (e) {
    if (e instanceof Error && (e as { code?: unknown }).code === "router-config-invalid") throw new RouterPrepareError("router-config-invalid", "Router configuration is invalid.");
    throw e;
  }
  const config: RouterConfig = configResult.config;
  if (!config.router.enabled) throw new RouterPrepareError("router-disabled", "Universal Prompt Router is disabled by project configuration.");
  const targetAgent = canonical(input.targetAgent?.trim() || config.defaultTargetAgent);
  if (!isCanonicalId(targetAgent) || !Object.hasOwn(agents, targetAgent)) {
    throw new RouterPrepareError("target-agent-unresolved", `Target agent is not a supported canonical ID. Supported IDs: ${Object.keys(agents).sort().join(", ")}.`);
  }
  const strict = input.strict ?? config.router.strictByDefault;
  const capabilities = normalizeCapabilities((input.capabilities ?? []).map(({ id }) => id));
  const parsed = parseTrigger({ prompt: input.prompt, mode: input.activation.mode, maxIntentBytes: Math.min(config.router.maxIntentBytes, 64_000) });
  if (!parsed.activated) {
    throw new RouterPrepareError(parsed.reason, parsed.reason === "trigger-required"
      ? "Start the prompt with @skillranger or /sr.\nExample: @skillranger проверь мобильное управление"
      : `Cannot prepare task: ${parsed.reason}.`);
  }
  if (Boolean(input.continuationToken) !== Boolean(input.clarificationAnswers)) throw new RouterPrepareError("continuation-invalid", "Continuation token and clarification answers must be supplied together.");
  if (input.routingProposal !== undefined && input.semanticHints !== undefined) throw new RouterPrepareError("routing-proposal-invalid", "routingProposal and semanticHints cannot be submitted together.");

  let catalogSnapshot: Awaited<ReturnType<typeof buildSkillCatalog>> | undefined;
  if (input.routingProposal !== undefined) {
    if (input.registry.kind !== "bundled") throw new RouterPrepareError("routing-proposal-invalid", "routingProposal requires the trusted bundled catalog.");
    try { catalogSnapshot = await buildSkillCatalog({ registryRoot: input.registry.root, domainsRoot }); } catch (e) {
      if (e instanceof SkillCatalogError) throw new RouterPrepareError("routing-integrity", "The trusted catalog could not be validated.");
      throw e;
    }
  }

  const routingDate = input.routingDate ?? new Date().toISOString().slice(0, 10);
  const fingerprint = await scanProject(input.projectRoot);
  const installed = (await readLockfile(input.projectRoot)).installed;
  let world: RoutingWorld;
  try {
    world = await loadRoutingWorld({ registry: input.registry, domainsRoot, projectRoot: input.projectRoot, targetAgent, skillInputs: input.skillInputs ?? {}, intent: parsed.normalizedIntent, installed });
  } catch (e) {
    if (e instanceof RoutingContextError || e instanceof RoutingVocabularyValidationError || (e instanceof Error && e.message.startsWith("routing-vocabulary-"))) {
      throw new RouterPrepareError("routing-integrity", "Routing vocabulary or ownership metadata is invalid.");
    }
    throw e;
  }

  const metadata = world.skills.filter((item): item is PreparedMetadata => item.skill !== undefined);
  const limits: RouterLimits = {
    ...defaultRouterLimits,
    maxSelectedRisk: config.router.maxSelectedRisk, maxEnvironmentSkills: config.router.maxEnvironmentSkills,
    maxTaskCompanions: config.router.maxTaskCompanions, maxVerificationSkills: config.router.maxVerificationSkills,
    maxAgentContextSkills: config.router.maxAgentContextSkills, maxCoreSkills: config.router.maxCoreSkills,
    maxTotalSelectedSkills: config.router.maxTotalSelectedSkills, maxInstructionBytes: config.router.maxInstructionBytes,
    maxAdditionalReadBytes: config.router.maxAdditionalReadBytes, maxSingleFileBytes: config.router.maxSingleFileBytes,
  };
  const entryInput: RoutingEntryInput = {
    world, fingerprint, trigger: parsed, activation: input.activation, targetAgent, strict, capabilities, routingDate, limits,
    ...(catalogSnapshot ? { catalog: catalogSnapshot } : {}),
    ...(input.routingProposal !== undefined ? { routingProposal: input.routingProposal } : {}),
    ...(input.semanticHints !== undefined ? { semanticHints: input.semanticHints } : {}),
  };
  const pipelineCall = (answers?: RoutingEntryInput["answers"]) => {
    try { return runRoutingEntry(answers === undefined ? entryInput : { ...entryInput, answers }); } catch (e) {
      if (e instanceof RoutingPipelineError) throw new RouterPrepareError(e.code as RouterPrepareError["code"], e.message, e.details);
      throw e;
    }
  };

  let decision = pipelineCall();
  if (decision.outcome.status === "catalog_refresh_required") return { ok: true, schemaVersion: "router-result/1.1", ...decision.outcome };

  const activation = { mode: input.activation.mode, ...(parsed.trigger === undefined ? {} : { trigger: parsed.trigger }) };
  const resultCommon = (outcome: DeterministicRoutingOutcome): PrepareTaskCommon => common({
    activation, profile: decision.taskProfile!, fingerprint, targetAgent, domains: decision.domains, routingDate,
    registryDigest: decision.digests.registryDigest, configDigest: configResult.digest, warnings: decision.warnings,
    strict, capabilities, signalDigest: decision.digests.signalDigest, vocabularyDigest: decision.digests.vocabularyDigest,
    semanticHintsDigest: decision.digests.semanticHintsDigest, mode: decision.mode, routingProposal: decision.routingProposal, outcome,
  });

  if (input.continuationToken && decision.outcome.status !== "clarification_required") throw new RouterPrepareError("continuation-invalid", "Continuation input does not match a routing clarification.");
  let projectIdentity: string | undefined;
  const projectIdentityFor = async () => projectIdentity ??= await new RouterStore(input.projectRoot).projectIdentity();

  if (decision.outcome.status === "clarification_required") {
    const tp = decision.taskProfile!;
    const binding: ContinuationBinding = {
      fingerprintDigest: routerRecordDigest(fingerprint), registryDigest: decision.digests.registryDigest, configDigest: configResult.digest,
      routingDate, targetAgent, strict, capabilities,
      promptProjection: { actions: tp.actions, artifactTypes: tp.artifactTypes, technologies: tp.technologies, qualityGoals: tp.qualityGoals, acceptanceCriteria: tp.acceptanceCriteria, domains: tp.domains.map(({ id }) => id), subtasks: tp.subtasks },
      routingProjection: {
        domains: decision.continuation.ambiguousDomainIds,
        ...(decision.routingProposal ? { routingProposalDigest: decision.routingProposal.proposalDigest, nominationOrder: decision.continuation.nominationOrder, skillAmbiguityIds: decision.continuation.skillAmbiguityIds } : {}),
      },
      projectIdentity: await projectIdentityFor(), routerAlgorithmVersion,
      signalDigest: decision.digests.signalDigest, vocabularyDigest: decision.digests.vocabularyDigest, semanticHintsDigest: decision.digests.semanticHintsDigest,
    };
    const questions = decision.outcome.clarification.questions;
    if (!input.continuationToken || !input.clarificationAnswers) {
      const token = createContinuationToken(binding, questions);
      const clarification = { questions };
      return { ...resultCommon({ status: "clarification_required", clarification }), status: "clarification_required", clarification, continuationToken: token.token, expiresAt: token.expiresAt };
    }
    try {
      decision = pipelineCall(validateContinuation({ token: input.continuationToken, answers: input.clarificationAnswers, binding, questions }).answers);
    } catch (e) {
      if (e instanceof RoutingPipelineError) throw new RouterPrepareError(e.code as RouterPrepareError["code"], e.message);
      if (e instanceof RouterPrepareError) throw e;
      const errCode = (e as { code?: string }).code;
      throw new RouterPrepareError(errCode === "continuation-expired" ? "continuation-expired" : errCode === "clarification-answer-invalid" ? "clarification-answer-invalid" : "continuation-invalid", "Continuation token or clarification answers are invalid.");
    }
  }

  const outcome = decision.outcome;
  if (outcome.status === "catalog_refresh_required") return { ok: true, schemaVersion: "router-result/1.1", ...outcome };
  if (outcome.status === "clarification_required") throw new RouterPrepareError("continuation-invalid", "Continuation answers did not resolve the routing clarification.");
  if (outcome.status === "no_matching_skills") { const r = { status: outcome.status, suggestedAction: outcome.suggestedAction, ...(outcome.reasonCode ? { reasonCode: outcome.reasonCode } : {}) }; return { ...resultCommon(r), ...r }; }
  if (outcome.status === "decomposition_required") { const r = { status: outcome.status, decomposition: outcome.decomposition }; return { ...resultCommon(r), ...r }; }
  if (outcome.status === "strict-requirements-unmet") {
    const r = {
      status: "strict_requirements_unmet" as const, missing: outcome.missing,
      installationSuggestions: outcome.missing.filter(({ requirement }) => requirement === "installed-skill")
        .map(({ skillId }) => ({ skillId, reason: "The selected strict workflow is not installed for this target agent.", nextTool: "plan_skill_install" as const })),
    };
    return { ...resultCommon(r), ...r };
  }
  if (outcome.status === "context_budget_exceeded") { const r = { status: outcome.status, requiredBytes: outcome.requiredBytes, allowedBytes: outcome.allowedBytes, blockingSkillIds: outcome.blockingSkillIds }; return { ...resultCommon(r), ...r }; }

  const selectedSkillIds = new Set(outcome.selectedSkillIds);
  const unselectedInput = Object.keys(input.skillInputs ?? {}).find((id) => !selectedSkillIds.has(id));
  if (unselectedInput) throw new RouterPrepareError("routing-integrity", `Skill input was supplied for an unselected skill: ${unselectedInput}.`);

  const { selections, primaryDomain: composedPrimaryDomain } = outcome;
  const base = resultCommon({ status: "prepared", selections });
  const selectedMetadata = outcome.selectedSkillIds.map((id) => metadata.find((m) => m.id === id)!).filter(Boolean);
  const sourceInventory = await createSkillSourceSnapshots(await Promise.all(selectedMetadata.map(async (item) => {
    const sourceRoot = item.installedRoot ?? item.skill.path;
    return {
      skillId: item.id, source: item.source!, version: item.version,
      packageChecksum: await computeSourcePackageChecksum(sourceRoot), auditDigest: item.auditDigest!,
      sourceRoot, authorizedRoot: item.installedRoot ? input.projectRoot : input.registry.root,
      locator: item.installedRoot ? { kind: "installed" as const, targetAgent, installedPath: item.entry!.installedPath } : { kind: "bundled-registry" as const, skillId: item.id },
      mandatoryPaths: strict && item.contractMustRead?.length ? item.contractMustRead : ["SKILL.md"],
    };
  })));
  await Promise.all(selectedMetadata.flatMap((item) => item.installedRoot && item.entry ? [assertInstalledMatches(item.skill, item.installedRoot, item.entry.checksum)] : []));

  const runtimeRunId = `run_${randomUUID()}`;
  const runtime: RuntimeRunReference = { kind: strict ? "strict-v2" : "lifecycle-v1", runId: runtimeRunId };
  const verificationCaps = [...new Set(selectedMetadata.flatMap(({ verificationRequiredCapabilities }) => verificationRequiredCapabilities ?? []))];
  const missingVerificationCaps = verificationCaps.filter((c) => !capabilities.includes(canonical(c)));
  const verificationRequired = decision.taskProfile!.acceptanceCriteria.length > 0 || verificationCaps.length > 0 || selections.verification.length > 0;
  const provisionalBase = {
    ...base, status: "prepared" as const, selections, requiredReads: requiredReadsFor(sourceInventory),
    run: { routerRunId: `route_${randomUUID().replaceAll("-", "").slice(0, 16)}`, runtimeRunId, runtime: runtime.kind, strict, readRevision: 0 },
    verification: { required: verificationRequired, available: verificationRequired && !missingVerificationCaps.length, missingCapabilities: missingVerificationCaps, expectedEvidenceKinds: decision.taskProfile!.acceptanceCriteria },
  };

  let runtimeClarification: RuntimeClarificationSummary | undefined;
  let runtimePayload: SkillRun | SkillRunV2;
  const bridge = createRouterRuntimeBridge(input.projectRoot, input.registry.root);
  if (strict) {
    try {
      runtimePayload = await createPreparedStrictSkillRun({
        projectRoot: input.projectRoot, targetAgent, domain: composedPrimaryDomain, intent: parsed.normalizedIntent,
        rawIntent: input.prompt, normalizedGoal: decision.taskProfile!.normalizedGoal, runtimeRunId, selections,
        metadata: selectedMetadata, fingerprint, skillInputs: input.skillInputs ?? {}, capabilities,
        storeRawIntent: input.rawIntentPersistence === "explicitly-authorized",
      });
    } catch (e) {
      if (e instanceof StrictSkillRunError && e.code === "strict-contract-missing" && e.details?.reason === "validator-ownership") {
        const r: DeterministicRoutingOutcome = { status: "strict_requirements_unmet", missing: [{ skillId: typeof e.details.skillId === "string" ? e.details.skillId : undefined, requirement: "strict-contract-v2" }], installationSuggestions: [] };
        return { ...resultCommon(r), ...r };
      }
      throw e;
    }
    const blocked = runtimePayload.skillLedgers.filter(({ outcome: o }) => o === "blocked");
    if (blocked.length) {
      const r: DeterministicRoutingOutcome = {
        status: "strict_requirements_unmet", installationSuggestions: [],
        missing: blocked.flatMap(({ skillId, applicability, contract }) => applicability.unmetPrerequisites.map((id) => ({
          skillId, requirement: contract.prerequisites.find((p) => p.id === id)?.kind === "input" ? "skill-input" as const : "capability" as const,
        }))),
      };
      return { ...resultCommon(r), ...r };
    }
  } else {
    const coreOutputContracts: Record<string, string[]> = {};
    for (const item of selectedMetadata) {
      const fields = item.skill.manifest.outputContract?.requiredReportFields;
      if (fields?.length) coreOutputContracts[item.id] = fields;
    }
    const lifecycle = await bridge.createLifecyclePayload({
      runtimeRunId, domain: composedPrimaryDomain, targetAgent, prompt: decision.taskProfile!.normalizedGoal,
      rawPrompt: input.prompt, policyIntent: parsed.normalizedIntent, profile: decision.taskProfile!,
      selections: provisionalBase, rawIntentPersistence: input.rawIntentPersistence === "explicitly-authorized", coreOutputContracts,
    });
    runtimePayload = lifecycle.payload;
    runtimeClarification = lifecycle.runtimeClarification;
  }

  const now = new Date().toISOString();
  const routerRun: RouterRun = {
    schemaVersion: "router-run/1.0", routerRunId: provisionalBase.run.routerRunId, revision: 0, readRevision: 0,
    state: "prepared", createdAt: now, updatedAt: now, projectIdentity: await projectIdentityFor(),
    taskProfile: decision.taskProfile!,
    routing: { ...base.routing, fingerprintDigest: base.project.fingerprintDigest, ...(decision.routingProposal ? { routingProposal: decision.routingProposal } : {}) },
    selections, sourceInventory, readLedger: [], runtime,
  };
  const runtimeStore = bridge.createRuntimeStore();
  await new RouterStore(input.projectRoot, { runtime: runtimeStore }).journaledCreate({ routerRun, runtimePayload, runtime: runtimeStore });
  return runtimeClarification ? { ...provisionalBase, runtimeClarification } : provisionalBase;
};

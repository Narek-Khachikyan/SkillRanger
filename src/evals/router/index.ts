import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultRegistryRoot } from "../../paths.ts";
import { scanProject } from "../../scanner/index.ts";
import { parseTrigger } from "../../router/trigger.ts";
import { loadRouterGoldenCases, routerEvalRoutingDate, type RouterGoldenCase } from "../../router/fixtures.ts";
import { runRoutingEntry } from "../../router/entry.ts";
import { canonicalizeJson } from "../../router/store.ts";
import { loadRoutingWorld, type RoutingWorldRegistry } from "../../router/world.ts";
import type { InstalledSkill } from "../../types.ts";
import { evaluateModelAssistedRouter } from "./model-assisted.ts";
import { canonicalSkillId, emptyFingerprint, privacyLeakageCountFor, publicOutcomeStatus, skillIndexById } from "./helpers.ts";

// Thresholds anchored to ADR 0012 + docs/router-evals.md.
export const routerEvalThresholds = {
  statusAccuracy: 1, primaryAccuracy: 0.9, domainPrecision: 0.85, domainRecall: 0.95,
  companionUsefulness: 1, irrelevantSelectionRate: 0, noMatchCorrectness: 1, clarificationCorrectness: 1,
  decompositionCorrectness: 1, strictEligibilityCorrectness: 1, naturalLanguageSignalRecall: 0.9,
  naturalLanguagePrimarySkillAccuracy: 0.88, requiredCompanionRecall: 1, forbiddenSelectionRate: 0,
  requiredSkillInclusion: 1, falsePositiveCompanionRate: 0.1, sameDomainDecompositionErrors: 0,
  crossDomainDecompositionCorrectness: 0.4, privacyLeakageCount: 0, deterministic: true,
} as const;

const ratio = (num: number, den: number) => Number((num / den).toFixed(3));
const sortedEqual = (a: string[], b: string[]) => canonicalizeJson([...a].sort()) === canonicalizeJson([...b].sort());

const buildCaseInput = async (root: string, input: RouterGoldenCase, normalizedIntent: string) => {
  const registry: RoutingWorldRegistry = input.registry === "bundled"
    ? { kind: "bundled", root: defaultRegistryRoot }
    : { kind: "merge", root: defaultRegistryRoot, fixtureRoot: path.join(root, "tests", "fixtures", "router-packs") };
  const installed: InstalledSkill[] = input.id === "strict-installed" ? [{
    skillId: "backend.auth-implementation", version: "1.0.0", checksum: `sha256:${"a".repeat(64)}`,
    targetAgent: "codex", scope: "repo", installedPath: ".agents/skills/backend.auth-implementation",
    source: { type: "curated", registry: "local", path: "skills/frontend" },
    audit: { riskLevel: "low", securityScore: 1, findings: [] },
  }] : [];
  const [world, fingerprint] = await Promise.all([
    loadRoutingWorld({ registry, projectRoot: root, targetAgent: "codex", skillInputs: {}, intent: normalizedIntent, installed }),
    input.registry === "bundled" && input.fixture === "frontend" ? scanProject(path.join(root, "fixtures", "next-react-ts")) : Promise.resolve(emptyFingerprint(root)),
  ]);
  return { world, fingerprint };
};

const evaluateCase = async (root: string, input: RouterGoldenCase) => {
  const parsed = parseTrigger({ prompt: input.prompt, mode: "explicit" });
  if (!parsed.activated) {
    return {
      status: parsed.reason, domainIds: [] as string[], primaryDomainId: undefined as string | undefined,
      selectedSkillCount: 0, selectedCompanionCount: 0, usefulCompanionCount: 0, instructionBytes: 0,
      privacyLeakageCount: 0, deterministic: true, signalIds: [] as string[], primarySkillId: undefined as string | undefined,
      selectedCompanionIds: [] as string[], selectedSkillIds: [] as string[],
      primaryExclusionReasons: {} as Record<string, string[]>, decomposedGoals: [] as string[],
    };
  }
  const metadata = await buildCaseInput(root, input, parsed.normalizedIntent);
  const entryInput = {
    world: metadata.world, fingerprint: metadata.fingerprint, trigger: parsed, activation: { mode: "explicit" as const },
    targetAgent: "codex", strict: input.strict, capabilities: input.capabilities, routingDate: routerEvalRoutingDate,
  };
  const decision = runRoutingEntry(entryInput), deterministic = canonicalizeJson(decision) === canonicalizeJson(runRoutingEntry(entryInput));
  const { outcome } = decision, expectedDomains = new Set(input.expected.domainIds);
  const prepared = outcome.status === "prepared" ? outcome : undefined;
  const companions = prepared ? [...prepared.selections.environment, ...prepared.selections.companions, ...prepared.selections.verification] : [];
  const usefulCompanions = companions.filter(({ domains, reasons }) => domains.some((id) => expectedDomains.has(id)) || reasons.some((r) => !r.startsWith("domain-match:")));
  const isMultiSubtask = outcome.status === "decomposition_required" && decision.taskProfile!.subtasks.length >= 2;
  const domainIds = isMultiSubtask
    ? decision.taskProfile!.subtasks.map((s) => s.candidateDomainIds[0]).filter((id): id is string => id !== undefined)
    : outcome.status === "clarification_required" ? decision.continuation.ambiguousDomainIds : decision.domains.map((d) => d.id);
  const skillById = skillIndexById(metadata.world.skills);
  return {
    status: publicOutcomeStatus(outcome.status), domainIds,
    primaryDomainId: prepared ? prepared.primaryDomain : decision.domains.find((d) => d.role === "primary")?.id,
    selectedSkillCount: prepared ? prepared.selectedSkillIds.length : 0,
    selectedCompanionCount: companions.length, usefulCompanionCount: usefulCompanions.length,
    instructionBytes: prepared ? prepared.selectedSkillIds.reduce((s, id) => s + (skillById.get(canonicalSkillId(id))?.instructionBytes ?? 0), 0) : 0,
    privacyLeakageCount: privacyLeakageCountFor(input.prompt, JSON.stringify(decision)), deterministic,
    signalIds: [...new Set([
      ...decision.signals.matchedSignals.map(({ kind, id }) => `${kind}:${id}`),
      ...(decision.taskProfile?.evidence.filter((e) => e.source === "prompt").map(({ kind, id }) => `${kind}:${id}`) ?? []),
      ...decision.signals.routingIntentTags.map((id) => `intent:${id}`),
    ])],
    primarySkillId: prepared?.selections.primary.skillId,
    selectedCompanionIds: prepared ? prepared.selections.companions.map((c) => c.skillId) : [],
    selectedSkillIds: prepared ? prepared.selectedSkillIds : [],
    primaryExclusionReasons: Object.fromEntries([...new Set(decision.rejections.map((r) => r.skillId))].map((id) => [id, decision.rejections.filter((r) => r.skillId === id).map((r) => r.reason)])),
    decomposedGoals: isMultiSubtask ? decision.taskProfile!.subtasks.map((s) => s.normalizedGoal) : [],
  };
};

type CaseResult = Awaited<ReturnType<typeof evaluateCase>>;

const summarize = (cases: RouterGoldenCase[], results: CaseResult[]) => {
  const expDomains = cases.map((c) => new Set(c.expected.domainIds));
  const domainMatches = results.reduce((s, r, i) => s + r.domainIds.filter((id) => expDomains[i]?.has(id) ?? false).length, 0);
  const predictedDomains = results.reduce((s, r) => s + r.domainIds.length, 0), expectedDomainCount = cases.reduce((s, c) => s + c.expected.domainIds.length, 0);
  const preparedIdx = cases.flatMap((c, i) => (c.expected.status === "prepared" && c.expected.domainIds.length > 0 ? [i] : []));
  const declaringReqIdx = cases.flatMap((c, i) => ((c.expected.requiredSkillIds ?? []).length > 0 ? [i] : []));
  const strictIdx = cases.flatMap((c, i) => (c.strict ? [i] : []));
  const catAcc = (status: RouterGoldenCase["expected"]["status"]) => {
    const idx = cases.flatMap((c, i) => (c.expected.status === status ? [i] : []));
    return idx.length === 0 ? 1 : ratio(idx.filter((i) => results[i].status === status).length, idx.length);
  };
  const selComp = results.reduce((s, r) => s + r.selectedCompanionCount, 0), usefulComp = results.reduce((s, r) => s + r.usefulCompanionCount, 0);
  const passed = results.filter((r, i) => r.status === cases[i].expected.status && r.deterministic).length, deterministic = results.every((r) => r.deterministic);
  return {
    caseCount: cases.length, passed, failed: cases.length - passed,
    statusAccuracy: ratio(results.filter((r, i) => r.status === cases[i].expected.status).length, Math.max(cases.length, 1)),
    primaryAccuracy: ratio(preparedIdx.filter((i) => results[i].primaryDomainId === cases[i].expected.domainIds[0]).length, Math.max(preparedIdx.length, 1)),
    domainPrecision: ratio(domainMatches, Math.max(predictedDomains, 1)), domainRecall: ratio(domainMatches, Math.max(expectedDomainCount, 1)),
    companionUsefulness: ratio(usefulComp, Math.max(selComp, 1)), irrelevantSelectionRate: ratio(selComp - usefulComp, Math.max(selComp, 1)),
    noMatchCorrectness: catAcc("no_matching_skills"), clarificationCorrectness: catAcc("clarification_required"), decompositionCorrectness: catAcc("decomposition_required"),
    requiredSkillInclusion: declaringReqIdx.length === 0 ? 1 : ratio(declaringReqIdx.filter((i) => (cases[i].expected.requiredSkillIds ?? []).every((id) => results[i].selectedSkillIds.includes(id))).length, declaringReqIdx.length),
    strictEligibilityCorrectness: strictIdx.length === 0 ? 1 : ratio(strictIdx.filter((i) => results[i].status === cases[i].expected.status).length, strictIdx.length),
    averageSelectedSkillCount: ratio(results.reduce((s, r) => s + r.selectedSkillCount, 0), Math.max(cases.length, 1)),
    instructionByteCost: results.reduce((s, r) => s + r.instructionBytes, 0), routingDeterminism: deterministic,
    privacyLeakageCount: results.reduce((s, r) => s + r.privacyLeakageCount, 0), deterministic,
  };
};

const summarizeNaturalLanguage = (cases: RouterGoldenCase[], results: CaseResult[]) => {
  const reqSig = cases.flatMap(({ expected }, i) => (expected.requiredSignals ?? []).map((signalId) => ({ i, signalId })));
  const primary = cases.flatMap(({ expected }, i) => (expected.primarySkillId ? [{ i, skillId: expected.primarySkillId }] : []));
  const reqComp = cases.flatMap(({ expected }, i) => (expected.requiredCompanionSkillIds ?? []).map((skillId) => ({ i, skillId })));
  const forbidden = cases.flatMap(({ expected }, i) => (expected.forbiddenSkillIds ?? []).map((skillId) => ({ i, skillId })));
  const sameDom = cases.flatMap(({ expected }, i) => (expected.status !== "decomposition_required" && expected.domainIds.length === 1 ? [i] : []));
  const crossDom = cases.flatMap(({ expected }, i) => (expected.status === "decomposition_required" && expected.domainIds.length >= 2 ? [i] : []));
  const invalid = [
    ["naturalLanguageSignalRecall", reqSig.length], ["naturalLanguagePrimarySkillAccuracy", primary.length], ["requiredCompanionRecall", reqComp.length],
    ["forbiddenSelectionRate", forbidden.length], ["sameDomainDecompositionErrors", sameDom.length], ["crossDomainDecompositionCorrectness", crossDom.length],
  ].filter(([, n]) => n === 0).map(([name]) => name as string);
  if (invalid.length > 0) throw new Error(`natural-language corpus invalid: zero denominator for ${invalid.join(", ")}`);

  const compIdx = new Set(cases.flatMap(({ expected }, i) => (expected.requiredCompanionSkillIds !== undefined || expected.allowedOptionalSkillIds !== undefined ? [i] : [])));
  const allComp = results.flatMap((r, i) => (compIdx.has(i) ? r.selectedCompanionIds.map((skillId) => ({ i, skillId })) : []));
  const fpComp = allComp.filter(({ i, skillId }) => !new Set([...(cases[i].expected.requiredCompanionSkillIds ?? []), ...(cases[i].expected.allowedOptionalSkillIds ?? [])]).has(skillId));
  return {
    naturalLanguageSignalRecall: ratio(reqSig.filter(({ i, signalId }) => results[i].signalIds.includes(signalId)).length, reqSig.length),
    naturalLanguagePrimarySkillAccuracy: ratio(primary.filter(({ i, skillId }) => results[i].status === "prepared" && results[i].primarySkillId === skillId).length, primary.length),
    requiredCompanionRecall: ratio(reqComp.filter(({ i, skillId }) => results[i].selectedCompanionIds.includes(skillId)).length, reqComp.length),
    forbiddenSelectionRate: ratio(forbidden.filter(({ i, skillId }) => results[i].selectedSkillIds.includes(skillId)).length, forbidden.length),
    falsePositiveCompanionRate: allComp.length === 0 ? 0 : ratio(fpComp.length, allComp.length),
    sameDomainDecompositionErrors: sameDom.filter((i) => results[i].status === "decomposition_required").length,
    crossDomainDecompositionCorrectness: ratio(crossDom.filter((i) =>
      results[i].status === "decomposition_required" && sortedEqual(results[i].domainIds, cases[i].expected.domainIds) &&
      results[i].decomposedGoals.length === cases[i].expected.domainIds.length && results[i].decomposedGoals.every((g) => g.trim().length > 0),
    ).length, crossDom.length),
  };
};

const deterministicRouterGatePassed = (m: ReturnType<typeof summarize>, nl: ReturnType<typeof summarizeNaturalLanguage>) => {
  const t = routerEvalThresholds;
  return (
    m.failed === 0 && m.statusAccuracy >= t.statusAccuracy && m.primaryAccuracy >= t.primaryAccuracy && m.domainPrecision >= t.domainPrecision &&
    m.domainRecall >= t.domainRecall && m.companionUsefulness >= t.companionUsefulness && m.irrelevantSelectionRate <= t.irrelevantSelectionRate &&
    m.noMatchCorrectness >= t.noMatchCorrectness && m.clarificationCorrectness >= t.clarificationCorrectness && m.decompositionCorrectness >= t.decompositionCorrectness &&
    m.strictEligibilityCorrectness >= t.strictEligibilityCorrectness && m.requiredSkillInclusion >= t.requiredSkillInclusion &&
    nl.naturalLanguageSignalRecall >= t.naturalLanguageSignalRecall && nl.naturalLanguagePrimarySkillAccuracy >= t.naturalLanguagePrimarySkillAccuracy &&
    nl.requiredCompanionRecall >= t.requiredCompanionRecall && nl.forbiddenSelectionRate <= t.forbiddenSelectionRate && nl.falsePositiveCompanionRate <= t.falsePositiveCompanionRate &&
    nl.sameDomainDecompositionErrors <= t.sameDomainDecompositionErrors && nl.crossDomainDecompositionCorrectness >= t.crossDomainDecompositionCorrectness &&
    m.privacyLeakageCount <= t.privacyLeakageCount && m.deterministic === t.deterministic
  );
};

export const evaluateRouterFixtures = async (root = process.cwd(), options: { includeQuarantine?: boolean } = {}) => {
  void options.includeQuarantine;
  const [cases, quarantineCases, syntheticWorld] = await Promise.all([
    loadRouterGoldenCases(path.join(root, "tests", "fixtures", "router-cases.json")),
    loadRouterGoldenCases(path.join(root, "tests", "fixtures", "router-paraphrase-cases.json")),
    loadRoutingWorld({ registry: { kind: "replace", root: path.join(root, "tests", "fixtures", "router-packs") }, projectRoot: root, targetAgent: "codex", skillInputs: {}, installed: [] }),
  ]);
  const [results, quarantineResults] = await Promise.all([Promise.all(cases.map((c) => evaluateCase(root, c))), Promise.all(quarantineCases.map((c) => evaluateCase(root, c)))]);
  const naturalLanguageMetrics = summarizeNaturalLanguage(quarantineCases, quarantineResults);
  const metrics = summarize([...cases, ...quarantineCases], [...results, ...quarantineResults]);
  const shippedIdx = cases.flatMap((c, i) => (c.registry === "bundled" ? [i] : [])), syntheticIdx = cases.flatMap((c, i) => (c.registry === "test-fixture" ? [i] : []));
  const modelAssisted = await evaluateModelAssistedRouter(root, { deterministicCorpusRegression: deterministicRouterGatePassed(metrics, naturalLanguageMetrics) });
  return {
    schemaVersion: "router-eval/1.0" as const, caseCount: cases.length + quarantineCases.length,
    syntheticPackCount: syntheticWorld.domains.length, syntheticSkillCount: syntheticWorld.skills.length,
    caseIds: [...cases, ...quarantineCases].map((c) => c.id), domainIds: syntheticWorld.domains.map((d) => d.id),
    routingDate: routerEvalRoutingDate, thresholds: routerEvalThresholds, metrics,
    suites: {
      shipped: summarize(shippedIdx.map((i) => cases[i]), shippedIdx.map((i) => results[i])),
      synthetic: summarize(syntheticIdx.map((i) => cases[i]), syntheticIdx.map((i) => results[i])),
      naturalLanguage: {
        gated: true, caseIds: quarantineCases.map((c) => c.id), metrics: { ...summarize(quarantineCases, quarantineResults), ...naturalLanguageMetrics },
        results: quarantineCases.map((input, i) => ({
          id: input.id, expected: input.expected.status, actual: quarantineResults[i].status,
          passed: quarantineResults[i].status === input.expected.status && quarantineResults[i].deterministic,
          signalIds: quarantineResults[i].signalIds, primarySkillId: quarantineResults[i].primarySkillId,
          selectedCompanionIds: quarantineResults[i].selectedCompanionIds, domainIds: quarantineResults[i].domainIds,
          decomposedGoals: quarantineResults[i].decomposedGoals,
          primaryExclusionReasons: Object.fromEntries(Object.keys(input.expected.requiredPrimaryExclusionReasons ?? {}).map((id) => [id, quarantineResults[i].primaryExclusionReasons[id] ?? []])),
        })),
      },
      modelAssisted: modelAssisted.benchmark,
    },
    modelAssisted, promotion: modelAssisted.promotion,
    results: cases.map((input, i) => ({ id: input.id, expected: input.expected.status, actual: results[i].status, passed: results[i].status === input.expected.status && results[i].deterministic, domainIds: results[i].domainIds })),
  };
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2).filter((arg) => arg !== "--");
  const unknown = args.find((arg) => arg !== "--include-quarantine");
  if (unknown) throw new Error(`Unknown router eval option: ${unknown}`);
  const report = await evaluateRouterFixtures(process.cwd(), { includeQuarantine: args.includes("--include-quarantine") });
  console.log(JSON.stringify(report, null, 2));
  if (!deterministicRouterGatePassed(report.metrics, report.suites.naturalLanguage.metrics) || report.promotion.verdict !== "promotable") process.exitCode = 1;
}

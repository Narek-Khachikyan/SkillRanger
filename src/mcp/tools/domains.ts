import path from "node:path";
import "../../domains/bundled.ts";
import { getDomainPack, inspectDomainPack, listDomainPacks } from "../../domains/registry.ts";
import {
  compileDesignMarkdownWithExamples, createDesignBriefScaffold, loadFrontendRecipes,
  recommendFrontendRecipe, validateDesignBrief, validateDesignDirection, validateDesignResult,
  type BrowserObservation, type DesignBrief, type DesignDirection,
} from "../../domains/frontend/design/index.ts";
import { loadFrontendEvalSuite } from "../../evals/frontend.ts";
import { BASELINE_KINDS, generateRunPlan, type BaselineKind } from "../../evals/runner.ts";
import { assertValidVerificationReport } from "../../runtime/skill-run/validation.ts";
import { createRepairRequest } from "../../runtime/verification.ts";
import type { VerificationReport } from "../../runtime/types.ts";
import { scanProject } from "../../scanner/index.ts";
import { McpToolError, mcpToolEffects, type JsonObject, type McpToolDefinition, type McpToolHandler } from "./types.ts";
import {
  jsonToolResult, nonEmptyStr, nonEmptyStrArr, optionalString, projectRootProperty,
  requireString, resolveProjectRoot, str, strArr, strictObj, toolDef,
} from "./utils.ts";

const evidenceListSchema = { type: "array", items: strictObj({ statement: nonEmptyStr(), source: str() }, ["statement"]) };

const designBriefSchema = strictObj({
  schemaVersion: { const: "1.0" },
  product: strictObj({
    domain: nonEmptyStr(), primaryUserOrActor: nonEmptyStr(), primaryTask: nonEmptyStr(),
    contentTypes: strArr(), usageFrequency: { enum: ["rare", "occasional", "frequent", "continuous", "unknown"] }, stakes: strArr(),
  }, ["domain", "primaryUserOrActor", "primaryTask", "contentTypes", "usageFrequency", "stakes"]),
  surface: strictObj({
    type: nonEmptyStr(), primaryAction: nonEmptyStr(),
    supportedViewports: { type: "array", minItems: 2, items: { type: "integer", minimum: 320 } },
    requiredStates: nonEmptyStrArr({ minItems: 1, description: "States listed here require browser evidence at every supported viewport." }),
  }, ["type", "primaryAction", "supportedViewports", "requiredStates"]),
  direction: strictObj({ requestedTone: strArr(), antiGoals: strArr(), existingDirection: nonEmptyStr() }, ["requestedTone", "antiGoals", "existingDirection"]),
  evidence: strictObj({ observed: evidenceListSchema, inferred: evidenceListSchema, assumed: evidenceListSchema, unknown: evidenceListSchema }, ["observed", "inferred", "assumed", "unknown"]),
}, ["schemaVersion", "product", "surface", "direction", "evidence"], {
  description: "Canonical frontend design brief. Pass the brief field of create_frontend_design_brief's result unchanged, or build it to this contract.",
});

const frontendResultInputSchema = strictObj({
  brief: designBriefSchema,
  direction: { type: "object" },
  observations: { type: "array", items: { type: "object" } },
  capabilities: strArr({ description: "Host capabilities available for verification. Additional entries are ignored. Recognized: browser, screenshots — both are required before any browser gate runs." }),
  iteration: { type: "integer", minimum: 0 },
  referenceDna: { type: "object", description: "Optional DNA-extraction artifact to validate against the reference-dna contract (attribute-vs-trade-dress boundary, evidence ladder, pixel-clone refusal)." },
}, ["brief", "direction"]);

const domainSpecs: Array<[string, string, string, JsonObject]> = [
  ["list_domains", "List Domains", "List registered SkillRanger domain packs and their public capabilities.", strictObj({})],
  ["inspect_domain", "Inspect Domain", "Inspect a registered domain pack, ownership rules, and artifacts.", strictObj({ domainId: str() }, ["domainId"])],
  ["create_frontend_design_brief", "Create Frontend Design Brief",
    "Create a structured design brief scaffold from deterministic project evidence. Unknown product facts remain explicit.",
    strictObj({
      projectRoot: projectRootProperty, domain: str(), primaryUserOrActor: str(), primaryTask: str(), surfaceType: str(), primaryAction: str(),
      requiredStates: nonEmptyStrArr({ minItems: 1, description: "Optional for compatibility; omission keeps the legacy loading/empty/error/success matrix. Explicit states require evidence at every supported viewport." }),
    })],
  ["recommend_frontend_recipe", "Recommend Frontend Recipe",
    "Rank approved frontend product recipes for a structured design brief. A brief that fails a hard gate returns ok:false with the findings that name the missing fields and no recommendations.",
    strictObj({ brief: designBriefSchema }, ["brief"])],
  ["validate_frontend_result", "Validate Frontend Result",
    "Apply stateless frontend gates to caller-supplied design artifacts and self-reported browser observations. It reads no project files and never certifies completion: an outcome other than verified means the work is not verified. Strict frontend completion must advance the persisted strict-v2 run through begin_skill_step, add_skill_evidence, complete_skill_step, verify_skill, finalize_skill_run, and inspect_skill_run; use capture_ui_evidence, compare_design_variants, and verify_visual_result when required by the selected frontend contracts.",
    frontendResultInputSchema],
  ["compile_frontend_design_spec", "Compile Frontend Design Spec",
    "Compile canonical frontend design artifacts into deterministic human-readable Markdown without writing files.",
    strictObj({ brief: designBriefSchema, direction: { type: "object" }, report: { type: "object" } }, ["brief", "direction"])],
  ["verify_frontend_result", "Validate Frontend Hard Gates (Stateless, Not Strict)",
    "Apply deterministic frontend hard gates to caller-supplied design artifacts and observations without creating, advancing, or certifying a persisted strict run. Never report this result as strict SkillRanger completion; strict frontend completion must advance the persisted strict-v2 run through begin_skill_step, add_skill_evidence, complete_skill_step, verify_skill, finalize_skill_run, and inspect_skill_run; use real capture_ui_evidence, compare_design_variants, and verify_visual_result when required by the selected frontend contracts.",
    frontendResultInputSchema],
  ["repair_frontend_result", "Plan Frontend Repair",
    "Create a bounded repair request from normalized findings. This tool does not edit project files.",
    strictObj({ report: { type: "object" }, maxIterations: { type: "integer", minimum: 1, maximum: 5 } }, ["report"])],
  ["run_domain_eval", "Plan Domain Eval",
    "Build a deterministic repeated A/B/C domain eval plan. This read-only tool does not execute model commands.",
    strictObj({ domainId: str(undefined, { enum: ["frontend"] }), suitePath: str(), skillSlice: str(), repetitions: { type: "integer", minimum: 1 }, baselines: { type: "array", items: { enum: [...BASELINE_KINDS] } } }, ["domainId"])],
];

export const domainToolDefinitions: McpToolDefinition[] = domainSpecs.map(([name, title, desc, schema]) =>
  toolDef(mcpToolEffects.readOnly, name, title, desc, schema));

const nonCertifyingNotice = [
  "NON-CERTIFYING STATELESS RESULT:",
  "This tool only validates caller-supplied frontend artifacts and observations.",
  "It does not read project files, and does not prove browser capture, an independent critic exchange, or a persisted strict SkillRanger run.",
  "Do not report strict verification as passed from this result.",
  "For strict frontend completion advance the persisted strict-v2 run through begin_skill_step, add_skill_evidence, complete_skill_step, verify_skill, finalize_skill_run, and inspect_skill_run; use capture_ui_evidence, compare_design_variants, and verify_visual_result when required by the selected frontend contracts. Only a persisted verified run with passed verification status certifies completion.",
].join(" ");

const statelessFrontendResult: McpToolHandler = async (args) => {
  const report = validateDesignResult({
    workflowId: "frontend.design-generation",
    brief: args.brief as DesignBrief,
    direction: args.direction as DesignDirection,
    observations: Array.isArray(args.observations) ? args.observations as BrowserObservation[] : [],
    capabilities: Array.isArray(args.capabilities) ? args.capabilities as string[] : [],
    iteration: typeof args.iteration === "number" ? args.iteration : 0,
    ...(args.referenceDna === undefined ? {} : { referenceDna: args.referenceDna }),
  }).report;
  const result = jsonToolResult(report);
  return { ...result, content: [...result.content, { type: "text", text: nonCertifyingNotice }] };
};

const requireVerificationReport = (value: unknown): VerificationReport => {
  try { assertValidVerificationReport(value); }
  catch { throw new McpToolError("invalid-arguments", "report must match the canonical verification report contract.", { argument: "report" }); }
  return value;
};

export const domainToolHandlers: Record<string, McpToolHandler> = {
  list_domains: async () => jsonToolResult({ domains: listDomainPacks().map(inspectDomainPack) }),
  inspect_domain: async (args) => {
    const domainId = requireString(args.domainId, "domainId");
    const domain = getDomainPack(domainId);
    if (!domain) throw new McpToolError("invalid-arguments", `Unknown domain: ${domainId}`, { domainId });
    return jsonToolResult(inspectDomainPack(domain));
  },
  create_frontend_design_brief: async (args) => {
    const projectRoot = resolveProjectRoot(args.projectRoot);
    const brief = createDesignBriefScaffold(await scanProject(projectRoot), {
      domain: optionalString(args.domain), primaryUserOrActor: optionalString(args.primaryUserOrActor),
      primaryTask: optionalString(args.primaryTask), surfaceType: optionalString(args.surfaceType),
      primaryAction: optionalString(args.primaryAction),
      requiredStates: Array.isArray(args.requiredStates) ? args.requiredStates as string[] : undefined,
    });
    return jsonToolResult({ projectRoot, brief, findings: validateDesignBrief(brief) });
  },
  recommend_frontend_recipe: async (args) => {
    const brief = args.brief as DesignBrief;
    const findings = validateDesignBrief(brief);
    if (findings.some((f) => f.gate === "hard")) return jsonToolResult({ ok: false, findings, recommendations: [] });
    return jsonToolResult({ ok: true, findings, recommendations: recommendFrontendRecipe(brief, await loadFrontendRecipes()) });
  },
  validate_frontend_result: statelessFrontendResult,
  verify_frontend_result: statelessFrontendResult,
  compile_frontend_design_spec: async (args) => {
    const brief = args.brief as DesignBrief;
    const direction = args.direction as DesignDirection;
    const findings = [...validateDesignBrief(brief), ...validateDesignDirection(brief, direction)];
    if (findings.some((f) => f.gate === "hard")) return jsonToolResult({ ok: false, findings });
    const markdown = await compileDesignMarkdownWithExamples(brief, direction, args.report === undefined ? undefined : requireVerificationReport(args.report));
    return jsonToolResult({ ok: true, markdown, bytes: Buffer.byteLength(markdown) });
  },
  repair_frontend_result: async (args) =>
    jsonToolResult(createRepairRequest(requireVerificationReport(args.report), typeof args.maxIterations === "number" ? args.maxIterations : 3)),
  run_domain_eval: async (args) => {
    const domainId = requireString(args.domainId, "domainId");
    if (domainId !== "frontend") throw new McpToolError("invalid-arguments", `No eval adapter is registered for domain: ${domainId}`, { domainId });
    const suitePath = optionalString(args.suitePath);
    const suite = await loadFrontendEvalSuite(suitePath ? path.resolve(suitePath) : undefined);
    const baselines = Array.isArray(args.baselines) ? args.baselines as BaselineKind[] : [...BASELINE_KINDS];
    if (baselines.some((b) => !BASELINE_KINDS.includes(b))) throw new McpToolError("invalid-arguments", "baselines contains an unsupported value", { argument: "baselines" });
    return jsonToolResult({
      domainId, execution: "host-required",
      plan: generateRunPlan(suite, { baselines, repetitions: typeof args.repetitions === "number" ? args.repetitions : 3, skillSlice: optionalString(args.skillSlice) }),
    });
  },
};

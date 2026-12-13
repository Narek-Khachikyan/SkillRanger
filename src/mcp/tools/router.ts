import { readFileSync } from "node:fs";
import { createRuntimeBridgedRouterReader, prepareTask, RouterPrepareError, routingProposalLimits } from "../../router/index.ts";
import type { PrepareTaskCoreInput, ReadRunSkillFileInput } from "../../router/types.ts";
import { RouterReaderError } from "../../router/reader.ts";
import { RouterStoreError } from "../../router/store.ts";
import { maxSkillInputEntries, SkillInputsError, validateSkillInputs } from "../../router/skill-inputs.ts";
import { McpToolError, mcpToolEffects, type JsonObject, type McpToolDefinition, type McpToolHandler } from "./types.ts";
import { digestSchema, jsonToolResult, nonEmptyStr, requireString, requireStringArray, str, strictObj, toolDef } from "./utils.ts";
import { routerContext } from "../router-context.ts";
import {
  catalogDiscoveryGuidance, catalogRefreshGuidance, completeRoleAwareNominationGuidance,
  explicitTriggerGuidance, fallbackRecallGuidance, legacyCatalogGuidance,
  mandatoryReadGuidance, proposalIntegrityGuidance, setupBoundaryGuidance,
} from "../../host-guidance.ts";

const routerResultSchema = JSON.parse(readFileSync(new URL("../../../schemas/router-tool-result.schema.json", import.meta.url), "utf8")) as JsonObject;
const canonicalIdSchema = str(undefined, { pattern: "^[a-z0-9][a-z0-9._-]{0,127}$" });
const interpretationFields = ["domains", "actions", "artifactTypes", "intentTags", "technologyTags", "qualityGoals"] as const;

const routerToolOutputSchema = (schemaVersion: "router-result/1.1" | "router-read-result/1.0", propertiesForTool: string[]) => {
  const copy = structuredClone(routerResultSchema) as JsonObject;
  delete copy["$id"];
  if (copy.properties && typeof copy.properties === "object" && !Array.isArray(copy.properties)) {
    copy.properties = Object.fromEntries(Object.entries(copy.properties as JsonObject).filter(([key]) => propertiesForTool.includes(key)));
  }
  if (Array.isArray(copy.oneOf)) {
    copy.oneOf = copy.oneOf.filter((entry) => {
      const props = entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as JsonObject).properties : undefined;
      const ver = props && typeof props === "object" && !Array.isArray(props) ? (props as JsonObject).schemaVersion : undefined;
      const c = ver && typeof ver === "object" && !Array.isArray(ver) ? (ver as JsonObject).const : undefined;
      return typeof c !== "string" || c === schemaVersion;
    });
  }
  return copy;
};

const prepareTaskOutputSchema = routerToolOutputSchema("router-result/1.1", [
  "ok", "schemaVersion", "status", "activation", "taskProfile", "project", "routing", "warnings",
  "run", "selections", "requiredReads", "runtimeClarification", "verification", "clarification",
  "continuationToken", "expiresAt", "decomposition", "suggestedAction", "missing",
  "installationSuggestions", "requiredBytes", "allowedBytes", "blockingSkillIds", "code", "message",
  "details", "reasonCode", "argument", "currentCatalogDigest", "nextTool",
]);

const readRunSkillFileOutputSchema = routerToolOutputSchema("router-read-result/1.0", [
  "ok", "schemaVersion", "routerRunId", "runtimeRunId", "runtime", "readRequestId", "readRevision",
  "skillId", "path", "mimeType", "content", "fileChecksum", "chunkChecksum", "deliveredOffset",
  "deliveredBytes", "totalBytes", "complete", "readStatus", "code", "message", "details", "reasonCode", "argument",
]);

const prepareAllowedKeys = ["prompt", "targetAgent", "hostCapabilities", "strict", "continuationToken", "clarificationAnswers", "semanticHints", "routingProposal", "skillInputs"] as const;
const readAllowedKeys = ["routerRunId", "readRequestId", "expectedReadRevision", "mode", "skillId", "path"] as const;

const inputSchema = strictObj({
  prompt: nonEmptyStr({ maxLength: 64000 }),
  targetAgent: nonEmptyStr({ maxLength: 128, description: "Canonical target agent ID, case-insensitive. Supported: claude-code, codex, cursor, gemini-cli, generic-agent-skills, opencode, universal. Omit to use the project default." }),
  hostCapabilities: { type: "array", maxItems: 64, uniqueItems: true, items: nonEmptyStr({ maxLength: 128 }) },
  strict: { type: "boolean" },
  continuationToken: nonEmptyStr({ maxLength: 4096 }),
  clarificationAnswers: { type: "array", maxItems: 8, items: strictObj({ questionId: nonEmptyStr({ maxLength: 128 }), value: nonEmptyStr({ maxLength: 128 }) }, ["questionId", "value"]) },
  semanticHints: { type: "object" },
  routingProposal: strictObj({
    schemaVersion: { const: "routing-proposal/1.0" },
    catalogDigest: digestSchema,
    catalogReceipt: nonEmptyStr({ maxLength: routingProposalLimits.maxCatalogReceiptBytes }),
    interpretation: strictObj(
      Object.fromEntries(interpretationFields.map((f) => [f, { type: "array", maxItems: routingProposalLimits.maxInterpretationItems, uniqueItems: true, items: canonicalIdSchema }])),
      interpretationFields,
    ),
    nominations: {
      type: "array", minItems: 1, maxItems: routingProposalLimits.maxNominations,
      items: strictObj({
        skillId: canonicalIdSchema,
        role: { enum: ["primary", "companion", "verification"] },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        evidenceText: nonEmptyStr({ maxLength: routingProposalLimits.maxEvidenceBytes, description: "Verbatim quote from the user's prompt that grounds this nomination, matched after routing normalization — NFKC case folding (including `ё` → `е`), every punctuation and symbol that is not a word character is mapped to a space (with `+`, `#`, `.` and `/` preserved only inside technology tokens), whitespace collapsed to single spaces and trimmed (summarized as case folding, punctuation-to-space, whitespace collapse); paraphrases are rejected with `evidence-not-in-normalized-prompt`." }),
      }, ["skillId", "role", "confidence", "evidenceText"]),
    },
    ambiguity: strictObj({ primarySkillIds: { type: "array", minItems: 2, maxItems: 3, uniqueItems: true, items: canonicalIdSchema } }, ["primarySkillIds"]),
  }, ["schemaVersion", "catalogDigest", "catalogReceipt", "interpretation", "nominations"]),
  skillInputs: { type: "object", maxProperties: maxSkillInputEntries, additionalProperties: { type: "object" }, description: "Strict-mode only. Maps a bundled skill ID to the input object required by that skill's input.schema.json." },
}, ["prompt"]);

const readInputSchema = strictObj({
  routerRunId: str(undefined, { pattern: "^route_[a-z0-9_-]{7,127}$" }),
  readRequestId: str(undefined, { format: "uuid" }),
  expectedReadRevision: { type: "integer", minimum: 0 },
  mode: { enum: ["mandatory-next", "optional-file"] },
  skillId: nonEmptyStr(), path: nonEmptyStr(),
}, ["routerRunId", "readRequestId", "expectedReadRevision", "mode"], {
  oneOf: [{ properties: { mode: { const: "mandatory-next" } } }, { properties: { mode: { const: "optional-file" } }, required: ["skillId", "path"] }],
});

export const routerToolDefinitions: McpToolDefinition[] = [
  toolDef(
    mcpToolEffects.runStateWrite, "prepare_task", "Prepare SkillRanger Task",
    `Canonical authoritative entrypoint after an ${explicitTriggerGuidance.replace(/^Use the SkillRanger workflow only after an /, "")} Preserve the complete, unmodified user request, including its leading or terminal trigger. ${catalogDiscoveryGuidance} ${completeRoleAwareNominationGuidance} ${legacyCatalogGuidance} ${catalogRefreshGuidance} ${proposalIntegrityGuidance} ${fallbackRecallGuidance} Do not submit semanticHints together with a routingProposal. ${mandatoryReadGuidance} ${setupBoundaryGuidance}`,
    inputSchema, prepareTaskOutputSchema,
  ),
  toolDef(
    { ...mcpToolEffects.runStateWrite, annotations: { ...mcpToolEffects.runStateWrite.annotations, idempotentHint: true } },
    "read_run_skill_file", "Read Prepared Skill Instructions",
    `${mandatoryReadGuidance} Use a new RFC 4122 UUID for each new read; retry a transport failure with the identical request and its current revision.`,
    readInputSchema, readRunSkillFileOutputSchema,
  ),
];

const allowedRouterCodes = new Set([
  "trigger-required", "empty-intent", "intent-too-large", "router-disabled", "target-agent-unresolved",
  "project-root-unauthorized", "continuation-invalid", "continuation-expired", "clarification-answer-invalid",
  "capability-invalid", "router-config-invalid", "raw-intent-confirmation-required", "routing-integrity",
  "semantic-hint-invalid", "routing-proposal-invalid", "skill-not-selected", "skill-source-unavailable",
  "skill-file-not-found", "skill-path-blocked", "skill-file-unsupported", "stale-skill-checksum",
  "read-request-conflict", "read-order-invalid", "context-budget-exceeded", "run-not-found", "run-integrity",
]);

const withRouterErrors = (handler: McpToolHandler): McpToolHandler => async (args) => {
  try { return await handler(args); }
  catch (error) {
    if (error instanceof McpToolError) throw error;
    if (error instanceof RouterPrepareError || error instanceof RouterReaderError) {
      const threaded = (error as RouterPrepareError).details;
      throw new McpToolError((allowedRouterCodes.has(error.code) ? error.code : "run-integrity") as never, error.message, {
        reasonCode: error.code, ...(threaded && typeof threaded === "object" ? threaded : {}),
      });
    }
    if (error instanceof RouterStoreError) throw new McpToolError(error.code === "run-not-found" ? "run-not-found" : "run-integrity", error.message, { reasonCode: error.code });
    throw error;
  }
};

export const routerToolHandlers: Record<string, McpToolHandler> = {
  prepare_task: withRouterErrors(async (args) => {
    const context = routerContext();
    const unknown = Object.keys(args).find((key) => !(prepareAllowedKeys as readonly string[]).includes(key));
    if (unknown) {
      throw new McpToolError(unknown === "projectRoot" || unknown === "registryRoot" ? "project-root-unauthorized" as never : "invalid-arguments", `Unknown router argument: ${unknown}.`, { argument: unknown });
    }
    if (args.skillInputs !== undefined && args.strict !== true) throw new McpToolError("invalid-arguments", "skillInputs is only available with strict: true.", { argument: "skillInputs" });
    const skillInputs = args.skillInputs === undefined ? undefined : await validateSkillInputs(args.skillInputs, context.registryRoot).catch((error) => {
      if (error instanceof SkillInputsError) throw new McpToolError("invalid-arguments", error.message, { argument: "skillInputs" });
      throw error;
    });
    return jsonToolResult(await prepareTask({
      projectRoot: context.projectRoot, registry: { kind: "bundled", root: context.registryRoot },
      prompt: requireString(args.prompt, "prompt"), activation: { mode: "explicit" },
      ...(typeof args.targetAgent === "string" ? { targetAgent: args.targetAgent } : {}),
      capabilities: (args.hostCapabilities === undefined ? [] : requireStringArray(args.hostCapabilities, "hostCapabilities")).map((id) => ({ id, source: "host-reported" as const })),
      ...(typeof args.strict === "boolean" ? { strict: args.strict } : {}),
      ...(typeof args.continuationToken === "string" ? { continuationToken: args.continuationToken } : {}),
      ...(Array.isArray(args.clarificationAnswers) ? { clarificationAnswers: args.clarificationAnswers as Array<{ questionId: string; value: string }> } : {}),
      ...(args.semanticHints !== undefined ? { semanticHints: args.semanticHints as PrepareTaskCoreInput["semanticHints"] } : {}),
      ...(args.routingProposal !== undefined ? { routingProposal: args.routingProposal as PrepareTaskCoreInput["routingProposal"] } : {}),
      ...(skillInputs === undefined ? {} : { skillInputs }),
    }));
  }),
  read_run_skill_file: withRouterErrors(async (args) => {
    const context = routerContext();
    const unknown = Object.keys(args).find((key) => !(readAllowedKeys as readonly string[]).includes(key));
    if (unknown) throw new McpToolError("invalid-arguments", `Unknown argument: ${unknown}.`, { argument: unknown });
    if (args.mode !== "mandatory-next" && args.mode !== "optional-file") throw new McpToolError("invalid-arguments", "mode must be mandatory-next or optional-file.", { argument: "mode" });
    return jsonToolResult(await createRuntimeBridgedRouterReader(context.projectRoot, context.registryRoot).read({
      routerRunId: requireString(args.routerRunId, "routerRunId"),
      readRequestId: requireString(args.readRequestId, "readRequestId"),
      expectedReadRevision: typeof args.expectedReadRevision === "number" ? args.expectedReadRevision : Number.NaN,
      mode: args.mode,
      ...(args.mode === "optional-file" ? { skillId: requireString(args.skillId, "skillId"), path: requireString(args.path, "path") } : {}),
    } as ReadRunSkillFileInput));
  }),
};

import { inspectSkillCatalog, SkillCatalogError } from "../../router/catalog.ts";
import {
  catalogDiscoveryGuidance,
  completeRoleAwareNominationGuidance,
  explicitTriggerGuidance,
  legacyCatalogGuidance,
  setupBoundaryGuidance,
} from "../../host-guidance.ts";
import { McpToolError, mcpToolEffects, type McpToolDefinition, type McpToolHandler } from "./types.ts";
import { digestSchema, jsonToolResult, nonEmptyStr, nonEmptyStrArr, strictObj, toolDef } from "./utils.ts";

const uniqueStrings = nonEmptyStrArr({ uniqueItems: true });
const skillStringFields = ["skillId", "displayName", "description", "version"] as const;
const skillArrayFields = [
  "domains", "roles", "actions", "artifactTypes", "intentTags",
  "technologyTags", "qualityGoals", "requiredCapabilities", "supportedAgents",
] as const;

const catalogDomainSchema = strictObj(
  { domainId: nonEmptyStr(), displayName: nonEmptyStr(), description: nonEmptyStr() },
  ["domainId", "displayName", "description"],
);

const catalogSkillSchema = strictObj(
  {
    ...Object.fromEntries(skillStringFields.map((field) => [field, nonEmptyStr()])),
    ...Object.fromEntries(skillArrayFields.map((field) => [field, uniqueStrings])),
    riskLevel: { enum: ["low", "medium", "high", "block"] },
  },
  [...skillStringFields, ...skillArrayFields.slice(0, 8), "riskLevel", "supportedAgents"],
);

const catalogOutputSchema = strictObj(
  {
    ok: { const: true },
    schemaVersion: { const: "skill-catalog/1.0" },
    catalogDigest: digestSchema,
    domains: { type: "array", items: catalogDomainSchema },
    skills: { type: "array", items: catalogSkillSchema },
    nextCursor: { oneOf: [nonEmptyStr(), { const: null }] },
    complete: { type: "boolean" },
    catalogReceipt: nonEmptyStr(),
  },
  ["ok", "schemaVersion", "catalogDigest", "domains", "skills", "nextCursor", "complete"],
);

export const catalogToolDefinitions: McpToolDefinition[] = [
  toolDef(
    mcpToolEffects.readOnly,
    "inspect_skill_catalog",
    "Inspect Trusted Skill Catalog",
    `${explicitTriggerGuidance} ${catalogDiscoveryGuidance} ${completeRoleAwareNominationGuidance} ${legacyCatalogGuidance} ${setupBoundaryGuidance} This read-only discovery never scans the project or local skills.`,
    strictObj({
      cursor: nonEmptyStr({ maxLength: 8_192, description: "Opaque continuation returned by the previous catalog page." }),
      expectedCatalogDigest: { ...digestSchema, description: "Digest returned by the previous catalog page." },
      maxItems: { type: "integer", minimum: 1, maximum: 64, description: "Maximum skill cards per page. Keep this unchanged across a cursor chain." },
      maxBytes: { type: "integer", minimum: 1, maximum: 256_000, description: "Maximum UTF-8 bytes for the page's domains and skill cards. Keep this unchanged across a cursor chain." },
    }),
    catalogOutputSchema,
  ),
];

const inspectCatalog: McpToolHandler = async (args) => {
  try {
    return jsonToolResult(await inspectSkillCatalog({
      ...(typeof args.cursor === "string" ? { cursor: args.cursor } : {}),
      ...(typeof args.expectedCatalogDigest === "string" ? { expectedCatalogDigest: args.expectedCatalogDigest } : {}),
      ...(args.maxItems === undefined ? {} : { maxItems: args.maxItems as number }),
      ...(args.maxBytes === undefined ? {} : { maxBytes: args.maxBytes as number }),
    }));
  } catch (error) {
    if (error instanceof SkillCatalogError) throw new McpToolError(error.code, error.message, error.details);
    throw error;
  }
};

export const catalogToolHandlers: Record<string, McpToolHandler> = { inspect_skill_catalog: inspectCatalog };

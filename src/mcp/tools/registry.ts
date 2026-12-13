import { auditSkill } from "../../audit/index.ts";
import { findSkill } from "../../registry/index.ts";
import { McpToolError, mcpToolEffects, type McpToolDefinition, type McpToolHandler } from "./types.ts";
import { jsonToolResult, registryRootProperty, requireString, resolveRegistryRoot, str, strictObj, toolDef } from "./utils.ts";

export const registryToolDefinitions: McpToolDefinition[] = [
  toolDef(
    mcpToolEffects.readOnly,
    "audit_skill",
    "Audit Skill",
    "Audit a local registry skill package for MVP security findings.",
    strictObj({ skillId: str("Registry skill id to audit."), registryRoot: registryRootProperty }, ["skillId"]),
  ),
];

const auditRegistrySkill: McpToolHandler = async (args) => {
  const skillId = requireString(args.skillId, "skillId");
  const skill = await findSkill(skillId, resolveRegistryRoot(args.registryRoot));
  if (!skill) throw new McpToolError("skill-not-found", `Skill not found: ${skillId}`, { skillId });
  return jsonToolResult(await auditSkill(skill));
};

export const registryToolHandlers: Record<string, McpToolHandler> = { audit_skill: auditRegistrySkill };

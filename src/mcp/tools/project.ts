import { groupRecommendationsByLane, recommendSkills } from "../../recommender/index.ts";
import { loadLocalRegistry } from "../../registry/index.ts";
import { scanProject } from "../../scanner/index.ts";
import { skillLanes, type SkillLane } from "../../types.ts";
import { McpToolError, mcpToolEffects, type McpToolDefinition, type McpToolHandler } from "./types.ts";
import {
  asString, jsonToolResult, optionalInt, optionalString, projectRootProperty,
  registryRootProperty, requireStringArray, resolveProjectRoot, resolveRegistryRoot,
  str, strArr, strictObj, toolDef,
} from "./utils.ts";

export const projectToolDefinitions: McpToolDefinition[] = [
  toolDef(
    mcpToolEffects.readOnly,
    "analyze_project",
    "Analyze Project",
    "Scan a project and return its deterministic stack fingerprint.",
    strictObj({ projectRoot: projectRootProperty }),
  ),
  toolDef(
    mcpToolEffects.readOnly,
    "recommend_skills",
    "Recommend Skills (Advisory Only)",
    "Return advisory recommendations for a project fingerprint and target agent without creating a run. For any explicit @skillranger, skillranger, or /sr workflow, use prepare_task instead; this tool cannot start or certify strict execution.",
    strictObj({
      projectRoot: projectRootProperty,
      registryRoot: registryRootProperty,
      targetAgent: str("Target agent id. Defaults to codex."),
      userIntent: str("Optional user intent used as an additional ranking signal."),
      lane: str("Optional skill lane filter.", { enum: [...skillLanes] }),
      limitPerLane: { type: "integer", minimum: 1, description: "Optional maximum recommendations to return per lane." },
      hostCapabilities: strArr({ description: "Optional host capabilities available for verified skill completion, such as browser and screenshots." }),
    }),
  ),
];

const optionalSkillLane = (value: unknown): SkillLane | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === "string" && skillLanes.includes(value as SkillLane)) return value as SkillLane;
  throw new McpToolError("invalid-arguments", `lane must be one of ${skillLanes.join(", ")}.`, { argument: "lane" });
};

const optionalHostCapabilities = (value: unknown) => {
  if (value === undefined) return [];
  const capabilities = requireStringArray(value, "hostCapabilities");
  if (capabilities.some((capability) => capability.trim() === "")) {
    throw new McpToolError("invalid-arguments", "hostCapabilities must not contain empty strings.", { argument: "hostCapabilities" });
  }
  return capabilities;
};

const analyzeProject: McpToolHandler = async (args) =>
  jsonToolResult({ fingerprint: await scanProject(resolveProjectRoot(args.projectRoot)) });

const recommendProjectSkills: McpToolHandler = async (args) => {
  const projectRoot = resolveProjectRoot(args.projectRoot);
  const targetAgent = asString(args.targetAgent, "codex");
  const [fingerprint, skills] = await Promise.all([
    scanProject(projectRoot),
    loadLocalRegistry(resolveRegistryRoot(args.registryRoot)),
  ]);
  const recommendations = recommendSkills(fingerprint, skills, {
    targetAgent,
    userIntent: optionalString(args.userIntent),
    lane: optionalSkillLane(args.lane),
    limitPerLane: optionalInt(args.limitPerLane, "limitPerLane", 1, "positive integer"),
    hostCapabilities: optionalHostCapabilities(args.hostCapabilities),
  });
  return jsonToolResult({
    projectRoot,
    targetAgent,
    recommendations,
    recommendationGroups: groupRecommendationsByLane(recommendations),
  });
};

export const projectToolHandlers: Record<string, McpToolHandler> = {
  analyze_project: analyzeProject,
  recommend_skills: recommendProjectSkills,
};

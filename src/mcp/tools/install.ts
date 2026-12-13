import { getAdapter } from "../../installers/codex.ts";
import { InstallAuditBlockedError } from "../../installers/types.ts";
import { readLockfile } from "../../lockfile/index.ts";
import { findSkill } from "../../registry/index.ts";
import { McpToolError, mcpToolEffects, type JsonObject, type McpToolDefinition, type McpToolHandler } from "./types.ts";
import {
  asInstallScope, asString, codedErrorToolResult, jsonToolResult, projectRootProperty,
  registryRootProperty, requireString, requireStringArray, resolveProjectRoot,
  resolveRegistryRoot, sameStrings, str, strArr, strictObj, toolDef,
} from "./utils.ts";

const sharedInstallProps = (skillDesc: string) => ({
  skillId: str(skillDesc),
  projectRoot: projectRootProperty,
  registryRoot: registryRootProperty,
  targetAgent: str("Target agent id. Defaults to codex."),
  scope: str("Install scope. Defaults to repo.", { enum: ["repo", "user"] }),
});

export const installToolDefinitions: McpToolDefinition[] = [
  toolDef(
    mcpToolEffects.readOnly,
    "list_installed_skills",
    "List Installed Skills",
    "Read a project's SkillRanger lockfile and return installed skill entries.",
    strictObj({ projectRoot: projectRootProperty }),
  ),
  toolDef(
    mcpToolEffects.readOnly,
    "plan_skill_install",
    "Plan Skill Install",
    "Return a dry-run install plan for a skill without writing files or updating the lockfile.",
    strictObj(sharedInstallProps("Registry skill id to plan installing."), ["skillId"]),
  ),
  toolDef(
    mcpToolEffects.exactInstallPlan,
    "install_skill",
    "Install Skill",
    "Install a skill only after explicit confirmation and an exact match with a prior dry-run plan. Writes skill files and updates the lockfile.",
    strictObj(
      {
        ...sharedInstallProps("Registry skill id to install."),
        confirm: { type: "boolean", description: "Must be true. Hosts should expose this as an explicit user-approved action." },
        expectedWrites: strArr({ description: "The writes array returned by plan_skill_install." }),
        expectedLockfileUpdates: strArr({ description: "The lockfileUpdates array returned by plan_skill_install." }),
      },
      ["skillId", "confirm", "expectedWrites", "expectedLockfileUpdates"],
    ),
  ),
];

const resolveInstallContext = async (args: JsonObject) => {
  const skillId = requireString(args.skillId, "skillId");
  const projectRoot = resolveProjectRoot(args.projectRoot);
  const targetAgent = asString(args.targetAgent, "codex");
  const scope = asInstallScope(args.scope);
  const skill = await findSkill(skillId, resolveRegistryRoot(args.registryRoot));
  if (!skill) throw new McpToolError("skill-not-found", `Skill not found: ${skillId}`, { skillId });
  const adapter = getAdapter(targetAgent);
  const planned = await adapter.planInstall(skill, { projectRoot, targetAgent, scope, dryRun: true });
  return { projectRoot, targetAgent, scope, skill, adapter, planned };
};

const listInstalledSkills: McpToolHandler = async (args) => {
  const projectRoot = resolveProjectRoot(args.projectRoot);
  return jsonToolResult({ projectRoot, installed: (await readLockfile(projectRoot)).installed });
};

const planSkillInstall: McpToolHandler = async (args) => {
  const { projectRoot, planned } = await resolveInstallContext(args);
  return jsonToolResult({ projectRoot, plan: planned });
};

const assertMatchingPlan = (field: "expectedWrites" | "expectedLockfileUpdates", expected: string[], current: string[]) => {
  if (sameStrings(expected, current)) return;
  const currentKey = field === "expectedWrites" ? "currentWrites" : "currentLockfileUpdates";
  throw new McpToolError("stale-plan", `${field} does not match the current install plan.`, {
    field,
    [field]: expected,
    [currentKey]: current,
  });
};

const installSkill: McpToolHandler = async (args) => {
  if (args.confirm !== true) {
    throw new McpToolError("confirmation-required", "install_skill requires confirm: true after reviewing plan_skill_install output.");
  }
  const expectedWrites = requireStringArray(args.expectedWrites, "expectedWrites");
  const expectedLockfileUpdates = requireStringArray(args.expectedLockfileUpdates, "expectedLockfileUpdates");
  const { projectRoot, targetAgent, scope, skill, adapter, planned } = await resolveInstallContext(args);
  assertMatchingPlan("expectedWrites", expectedWrites, planned.writes);
  assertMatchingPlan("expectedLockfileUpdates", expectedLockfileUpdates, planned.lockfileUpdates);
  try {
    const applied = await adapter.applyInstall(skill, { projectRoot, targetAgent, scope, dryRun: false });
    return jsonToolResult({ ok: true, projectRoot, plan: applied.plan, audit: applied.audit, installed: applied.installed });
  } catch (error) {
    if (error instanceof InstallAuditBlockedError) {
      return codedErrorToolResult("audit-blocked", error.message, {
        reason: "audit-blocked", projectRoot, plan: error.plan, audit: error.audit,
      });
    }
    throw error;
  }
};

export const installToolHandlers: Record<string, McpToolHandler> = {
  list_installed_skills: listInstalledSkills,
  plan_skill_install: planSkillInstall,
  install_skill: installSkill,
};

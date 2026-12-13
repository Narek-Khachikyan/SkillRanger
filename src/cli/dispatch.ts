import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanProject } from "../scanner/index.ts";
import { loadLocalRegistry, findSkill, validateLocalRegistry } from "../registry/index.ts";
import { groupRecommendationsByLane, recommendSkills } from "../recommender/index.ts";
import { auditSkill } from "../audit/index.ts";
import { getAdapter } from "../installers/codex.ts";
import { verifyInstalledSkills } from "../installers/verify.ts";
import { applyUninstall, planUninstall } from "../installers/uninstall.ts";
import { readLockfile } from "../lockfile/index.ts";
import { packageRoot } from "../paths.ts";
import "../domains/bundled.ts";
import { getDomainPack, inspectDomainPack, listDomainPacks } from "../domains/registry.ts";
import { bundleFrontendCraft } from "../release/craft-bundle.ts";
import {
  asCapabilities, asPositiveInteger, asSkillLane, asString, formatProjectPath,
  formatSignalNames, optString, printDetectedSignals, printJson, printPathList,
  type CommandArgs,
} from "./helpers.ts";

const runMode = () => {
  const candidates = [process.argv[1] ?? "", fileURLToPath(import.meta.url)];
  if (candidates.some((c) => c.includes(`${path.sep}src${path.sep}`))) return "source-run";
  if (candidates.some((c) => c.includes(`${path.sep}dist${path.sep}`))) return "compiled-binary";
  return "unknown";
};

const formatScoreBreakdown = ({ scoreBreakdown: b }: { scoreBreakdown: Record<string, number> }) =>
  `stack ${b.stackMatch.toFixed(3)}; intent ${b.userIntentMatch.toFixed(3)}; quality ${b.effectiveQualityScore.toFixed(3)} (editorial ${b.qualityScore.toFixed(3)}); security ${b.securityScore.toFixed(3)}; freshness ${b.freshnessScore.toFixed(3)}; compatibility ${b.compatibilityScore.toFixed(3)}; evaluation penalty ${b.evaluationPenalty.toFixed(3)}; lane adj ${b.laneAdjustment.toFixed(3)}; skill adj ${b.skillAdjustment.toFixed(3)}`;

const validateRegistryCmd = async ({ flags, registryRoot }: CommandArgs) => {
  const report = await validateLocalRegistry(registryRoot);
  if (flags.json) printJson(report); else console.log(`Registry valid: ${report.skills.length} skills`);
};

const auditRegistryCmd = async ({ flags, registryRoot }: CommandArgs) => {
  const validation = await validateLocalRegistry(registryRoot);
  const audits = await Promise.all((await loadLocalRegistry(registryRoot)).map((s) => auditSkill(s)));
  const failed = audits.filter((r) => r.riskLevel !== "low" || r.findings.length > 0);
  const report = { ok: failed.length === 0, validatedSkills: validation.skills.length, audits };
  if (flags.json) printJson(report);
  else console.log([`Registry audit: ${audits.length} skills, ${failed.length} failed`, ...failed.map((f) => `- ${f.skillId}: risk ${f.riskLevel}, findings ${f.findings.length}`)].join("\n"));
  if (!report.ok) throw new Error("Registry audit failed.");
};

const commands: Record<string, (args: CommandArgs) => Promise<void>> = {
  "domain:list": async ({ flags }) => {
    const domains = listDomainPacks().map(inspectDomainPack);
    if (flags.json) printJson({ domains }); else for (const d of domains) console.log(`${d.id}@${d.version}  ${d.displayName}`);
  },
  "domain:inspect": async ({ positionals, flags }) => {
    const domainId = positionals[0];
    if (!domainId) throw new Error("Missing domain id.");
    const domain = getDomainPack(domainId);
    if (!domain) throw new Error(`Domain not found: ${domainId}`);
    const r = inspectDomainPack(domain);
    if (flags.json) printJson(r);
    else console.log(`${r.displayName} (${r.id}) @ ${r.version}\nCapabilities: ${r.capabilities.join(", ")}\nSkills: ${r.ownership.map((o) => o.primarySkill).join(", ")}`);
  },
  scan: async ({ positionals, flags }) => {
    const fp = await scanProject(path.resolve(positionals[0] ?? "."));
    if (flags.json) { printJson(fp); return; }
    console.log(`Project: ${fp.root}`);
    if (fp.packageManager) console.log(`Package manager: ${fp.packageManager.name} (${fp.packageManager.evidence.join(", ")})`);
    printDetectedSignals(fp);
  },
  recommend: async ({ positionals, flags, registryRoot }) => {
    const targetAgent = asString(flags.target, "codex");
    const [fp, skills] = await Promise.all([scanProject(path.resolve(positionals[0] ?? ".")), loadLocalRegistry(registryRoot)]);
    const recommendations = recommendSkills(fp, skills, {
      targetAgent, userIntent: optString(flags.intent), lane: asSkillLane(flags.lane),
      limitPerLane: asPositiveInteger(flags["limit-per-lane"], "--limit-per-lane"), hostCapabilities: asCapabilities(flags.capabilities),
    });
    if (flags.json) { printJson({ recommendations, recommendationGroups: groupRecommendationsByLane(recommendations) }); return; }
    if (recommendations.length === 0) {
      const langs = formatSignalNames(fp.languages, "unknown");
      const types = fp.projectTypes.map((p) => p.type).join(", ") || "unknown";
      const domains = listDomainPacks().map((d) => d.manifest.id).join("\n- ") || "frontend";
      console.log(`No compatible skills found.\n\nDetected:\n- Languages: ${langs}\n- Project types: ${types}\n\nBundled domains:\n- ${domains}\n\nNext:\n- continue without SkillRanger;\n- add an audited domain pack that supports this project.`);
      return;
    }
    console.log(`Recommendations for ${targetAgent}:`);
    for (const group of groupRecommendationsByLane(recommendations)) {
      console.log(`\n${group.lane}:`);
      group.recommendations.forEach((r, i) => {
        console.log(`${i + 1}. ${r.skillId}${r.category ? `  ${r.category}` : ""}  score ${r.score.toFixed(3)}  risk ${r.riskLevel}\n   ${r.reasons.join("; ")}`);
        if (r.verification.status !== "ready") console.log(`   verification: ${r.verification.status} (${r.verification.missingCapabilities.join(", ")} unavailable)`);
        if (flags.explain) console.log(`   score drivers: ${formatScoreBreakdown(r)}`);
      });
    }
  },
  setup: async (args) => (await import("./setup.ts")).handleSetup(args),
  audit: async ({ positionals, flags, registryRoot }) => {
    const skillId = positionals[0];
    if (!skillId) throw new Error("Missing skill id.");
    const skill = await findSkill(skillId, registryRoot);
    if (!skill) throw new Error(`Skill not found: ${skillId}`);
    const r = await auditSkill(skill);
    if (flags.json) { printJson(r); return; }
    console.log(`${r.skillId}: risk ${r.riskLevel}, security ${r.securityScore}, ${r.checksum}`);
    if (r.findings.length === 0) console.log("No findings.");
    else for (const f of r.findings) console.log(`- [${f.severity}] ${f.code}${f.path ? ` (${f.path})` : ""}: ${f.message}`);
  },
  "validate:registry": validateRegistryCmd,
  "lint:skills": validateRegistryCmd,
  "audit:registry": auditRegistryCmd,
  "publish:check": auditRegistryCmd,
  "bundle:craft": async ({ flags }) => {
    const r = await bundleFrontendCraft();
    if (flags.json) printJson(r);
    else console.log([`Craft catalog bundled (${r.catalogIdentity.id}): ${r.files.length} files`, ...r.files.map((f) => `- ${f}`)].join("\n"));
  },
  "eval:frontend": async (args) => (await import("./eval-frontend.ts")).handleEvalFrontend(args),
  install: async ({ positionals, flags, registryRoot }) => {
    const skillId = positionals[0];
    if (!skillId) throw new Error("Missing skill id.");
    const projectRoot = path.resolve(asString(flags.project, "."));
    const targetAgent = asString(flags.target, "codex");
    const scope = asString(flags.scope, "repo") as "repo" | "user";
    const dryRun = Boolean(flags["dry-run"]) || !flags.yes;
    const skill = await findSkill(skillId, registryRoot);
    if (!skill) throw new Error(`Skill not found: ${skillId}`);
    const adapter = getAdapter(targetAgent);
    const mode = flags.copy ? "copy" : "symlink";
    const plan = dryRun
      ? await adapter.planInstall(skill, { projectRoot, targetAgent, scope, dryRun, mode })
      : (await adapter.applyInstall(skill, { projectRoot, targetAgent, scope, dryRun: false, mode })).plan;
    if (flags.json) { printJson({ plan, nextStep: dryRun ? "Re-run with --yes to apply." : "Installed and locked." }); return; }
    console.log(`${dryRun ? `Install plan for ${plan.skillId}` : `Installed ${plan.skillId}`}\nTarget: ${plan.targetAgent}, scope ${plan.scope}`);
    printPathList(dryRun ? "Would write:" : "Wrote:", projectRoot, plan.writes);
    printPathList(dryRun ? "Would update:" : "Updated:", projectRoot, plan.lockfileUpdates);
    for (const w of plan.warnings) console.log(`Warning: ${w}`);
    if (dryRun) console.log("Next: re-run with --yes to apply.");
    else console.log(`Use: start or reload ${plan.targetAgent} in this repo; the skill is available at ${plan.writes[0] ? path.dirname(formatProjectPath(projectRoot, plan.writes[0])) : ".agents/skills"}.`);
  },
  verify: async ({ positionals, flags, registryRoot }) => {
    const projectRoot = path.resolve(asString(flags.project, positionals[0] ?? "."));
    const r = await verifyInstalledSkills({ projectRoot, registryRoot, skillId: optString(flags.skill), targetAgent: optString(flags.target) });
    if (flags.json) { printJson(r); if (!r.verified) process.exitCode = 1; return; }
    if (r.entries.length === 0) { console.log(`No matching installed skills to verify in ${projectRoot}.`); return; }
    for (const e of r.entries) console.log(`${e.skillId}\nTarget: ${e.targetAgent}\nStatus: ${e.status}${e.reason ? `\nReason: ${e.reason}` : ""}\n`);
    if (!r.verified) process.exitCode = 1;
  },
  uninstall: async ({ positionals, flags, registryRoot }) => {
    const skillId = positionals[0] ?? asString(flags.skill, "");
    if (!skillId) throw new Error("Missing skill id for uninstall.");
    const projectRoot = path.resolve(asString(flags.project, "."));
    const targetAgent = optString(flags.target);
    const scope = asString(flags.scope, "repo") as "repo" | "user";
    const dryRun = !flags.yes;
    const r = dryRun
      ? { plan: await planUninstall({ projectRoot, skillId, targetAgent, scope, dryRun: true, registryRoot }), applied: false }
      : await applyUninstall({ projectRoot, skillId, targetAgent, scope, dryRun: false, registryRoot });
    if (flags.json) { printJson({ ...r, nextStep: dryRun ? "Re-run with --yes to apply uninstall." : "Uninstalled successfully." }); return; }
    if (r.plan.warnings.some((w) => w.includes("is not installed"))) { console.log(`Skill ${skillId} is not installed.`); return; }
    if (dryRun) console.log(["Would remove:", ...r.plan.wouldRemove.map((i) => `- ${i}`), "Would update:", ...r.plan.wouldUpdate.map((i) => `- ${i}`)].join("\n"));
    else console.log(`Uninstalled ${skillId} successfully.`);
  },
  installed: async ({ positionals, flags, registryRoot }) => {
    const projectRoot = path.resolve(asString(flags.project, positionals[0] ?? "."));
    const lockfile = await readLockfile(projectRoot);
    const verification = flags.verify ? await verifyInstalledSkills({ projectRoot, registryRoot }) : undefined;
    if (flags.json) { printJson({ projectRoot, installed: lockfile.installed, ...(verification ? { verification } : {}) }); return; }
    console.log(`Installed skills for ${projectRoot}:`);
    if (lockfile.installed.length === 0) { console.log("No skills installed."); return; }
    const vMap = verification ? new Map(verification.entries.map((v) => [`${v.skillId}:${v.targetAgent}:${v.scope}`, v])) : undefined;
    for (const e of lockfile.installed) {
      const v = vMap?.get(`${e.skillId}:${e.targetAgent}:${e.scope}`);
      console.log(`- ${e.skillId}@${e.version} -> ${e.installedPath} (${e.targetAgent}, ${e.scope})${v ? ` [${v.status}]` : ""}`);
    }
  },
  doctor: async ({ registryRoot }) => {
    const skills = await loadLocalRegistry(registryRoot);
    console.log(`Registry skills: ${skills.length}\nNode: ${process.version}\nRun mode: ${runMode()}\nPackage root: ${packageRoot}\nRegistry root: ${registryRoot}\nAdapters: codex, claude-code, opencode, cursor, gemini-cli, generic-agent-skills, universal`);
  },
};

export const dispatchCliCommand = async (args: CommandArgs): Promise<void> => {
  if (args.command === "eval:visual") {
    if (await (await import("./visual-eval.ts")).handleVisualEvalCommand(args)) return;
  } else if (args.command.startsWith("release:")) {
    if (await (await import("./release.ts")).handleReleaseCommand(args)) return;
  } else if (args.command === "task" || args.command === "task:read") {
    if (await (await import("./task.ts")).handleTaskCliCommand(args)) return;
  } else if (args.command.startsWith("run:")) {
    if (await (await import("./runs.ts")).handleRunCliCommand(args)) return;
  } else if (args.command.startsWith("design:")) {
    if (await (await import("./design.ts")).handleDesignCliCommand(args)) return;
  }
  const handler = commands[args.command];
  if (!handler) throw new Error(`Unknown command: ${args.command}`);
  await handler(args);
};

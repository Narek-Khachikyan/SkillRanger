import path from "node:path";
import * as readline from "node:readline";
import { scanProject } from "../scanner/index.ts";
import { loadLocalRegistry, findSkill } from "../registry/index.ts";
import { recommendSkills } from "../recommender/index.ts";
import { auditSkill } from "../audit/index.ts";
import { detectInstalledAgents, getAdapter } from "../installers/codex.ts";
import { setupAgentTypes, type SetupAgentType } from "../installers/agents.ts";
import { planSkillRangerAgentContext, upsertSkillRangerAgentContext } from "../installers/agent-context.ts";
import { listDomainPacks } from "../domains/registry.ts";
import type { InstallPlan, Recommendation, RegistrySkill } from "../types.ts";
import { summarizeSetupRecommendations } from "./setup-recommendations.ts";
import {
  asPositiveInteger, asSkillLane, formatSignalNames, optString, printDetectedSignals, printPathList,
  type CommandArgs, type FlagValue,
} from "./helpers.ts";

const withRawKeypress = async <T>(setup: (finish: (v: T) => void) => (input: string, key: readline.Key) => void): Promise<T> => {
  const { stdin } = process;
  const wasRaw = stdin.isRaw ?? false;
  const hadRawMode = typeof stdin.setRawMode === "function";
  readline.emitKeypressEvents(stdin);
  if (hadRawMode) stdin.setRawMode(true);
  stdin.resume();
  let onKeypress: (input: string, key: readline.Key) => void = () => undefined;
  try {
    return await new Promise<T>((resolve) => {
      let done = false;
      onKeypress = setup((v) => { if (!done) { done = true; resolve(v); } });
      stdin.on("keypress", onKeypress);
    });
  } finally {
    stdin.off("keypress", onKeypress);
    if (hadRawMode) stdin.setRawMode(wasRaw);
    if (!wasRaw) stdin.pause();
  }
};

const promptToggleList = async <T>(opts: {
  helperText: string; items: T[]; initialSelected: T[]; label: (item: T, index: number) => string; title: string;
}): Promise<{ cancelled: boolean; selected: T[] }> => {
  if (opts.items.length === 0) return { cancelled: false, selected: [] };
  const { stdout } = process;
  const selected = new Set(opts.items.flatMap((item, i) => (opts.initialSelected.includes(item) ? [i] : [])));
  let cursor = 0;
  let rendered = 0;
  const render = () => {
    if (rendered > 0) { readline.moveCursor(stdout, 0, -rendered); readline.clearScreenDown(stdout); }
    const lines = [
      opts.title, opts.helperText, "",
      ...opts.items.map((item, i) => `${i === cursor ? ">" : " "} [${selected.has(i) ? "x" : " "}] ${opts.label(item, i)}`),
      "", `Selected ${selected.size}/${opts.items.length}`,
    ];
    stdout.write(`${lines.join("\n")}\n`);
    rendered = lines.length;
  };
  return withRawKeypress((resolve) => {
    const finish = (res: { cancelled: boolean; selected: T[] }) => { stdout.write("\n"); resolve(res); };
    render();
    return (_input, key) => {
      if ((key.ctrl && key.name === "c") || key.name === "escape" || key.name === "q") return finish({ cancelled: true, selected: [] });
      if (key.name === "return" || key.name === "enter") return finish({ cancelled: false, selected: opts.items.filter((_i, idx) => selected.has(idx)) });
      if (key.name === "up" || key.name === "k") { cursor = Math.max(0, cursor - 1); render(); }
      else if (key.name === "down" || key.name === "j") { cursor = Math.min(opts.items.length - 1, cursor + 1); render(); }
      else if (key.name === "space") { selected.has(cursor) ? selected.delete(cursor) : selected.add(cursor); render(); }
      else if (key.name === "a") {
        if (selected.size === opts.items.length) selected.clear(); else opts.items.forEach((_i, idx) => selected.add(idx));
        render();
      }
    };
  });
};

const promptYesNo = async (message: string): Promise<boolean> => {
  process.stdout.write(`${message} (y/N) `);
  return withRawKeypress((resolve) => {
    const finish = (ok: boolean, out: string) => { process.stdout.write(`${out}\n`); resolve(ok); };
    return (_input, key) => {
      if (key.ctrl && key.name === "c") finish(false, "");
      else if (key.name === "return" || key.name === "enter" || key.name === "escape" || key.name === "n") finish(false, key.name === "n" ? "n" : "");
      else if (key.name === "y") finish(true, "y");
    };
  });
};

const parseSetupTargets = (targetFlag: FlagValue): SetupAgentType[] | undefined => {
  if (targetFlag === undefined) return undefined;
  if (typeof targetFlag !== "string" || targetFlag.trim() === "") throw new Error(`--target must be one of ${setupAgentTypes.join(", ")}.`);
  const parsed = targetFlag.split(",").map((t) => t.trim()).filter(Boolean);
  const invalid = parsed.filter((t) => !setupAgentTypes.includes(t as SetupAgentType));
  if (invalid.length > 0) throw new Error(`--target must be one or more of ${setupAgentTypes.join(", ")} (invalid: ${invalid.join(", ")}).`);
  return [...new Set(parsed)] as SetupAgentType[];
};

export const handleSetup = async ({ positionals, flags, registryRoot }: CommandArgs) => {
  const autoConfirm = Boolean(flags.yes);
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const userIntent = optString(flags.intent);
  if (!interactive && !autoConfirm) {
    console.error("skillranger setup requires an interactive terminal. Use `skillranger recommend ...` and `skillranger install ... --yes` for non-interactive usage.");
    process.exitCode = 1;
    return;
  }
  if (autoConfirm && !userIntent?.trim()) throw new Error("setup --yes requires --intent so SkillRanger can install one primary skill and compatible companions.");

  const projectRoot = path.resolve(positionals[0] ?? ".");
  const lane = asSkillLane(flags.lane);
  const limitPerLane = asPositiveInteger(flags["limit-per-lane"], "--limit-per-lane");
  const [fp, skills] = await Promise.all([scanProject(projectRoot), loadLocalRegistry(registryRoot)]);
  const explicitTargets = parseSetupTargets(flags.target);
  const detectedAgents = explicitTargets ?? (await detectInstalledAgents()).filter((t): t is SetupAgentType => setupAgentTypes.includes(t as SetupAgentType));
  const toggleHint = "Use Up/Down to move, Space to toggle, Enter to continue, q/Esc to cancel.";
  const targetSel = explicitTargets
    ? { cancelled: false, selected: explicitTargets }
    : interactive
      ? await promptToggleList({
          helperText: toggleHint, items: [...setupAgentTypes], title: "Install for which agents?",
          initialSelected: detectedAgents.length > 0 ? detectedAgents : (["claude-code", "codex", "opencode"] as SetupAgentType[]).filter((t) => setupAgentTypes.includes(t)),
          label: (t) => `${t}${detectedAgents.includes(t) ? "  detected" : ""}`,
        })
      : { cancelled: false, selected: detectedAgents };
  if (targetSel.cancelled) { console.log("Cancelled. No files were changed."); return; }
  if (targetSel.selected.length === 0) { console.log("No target agents selected. No files were changed."); return; }

  const targetAgents = targetSel.selected;
  const scope = flags.scope === "repo" || flags.scope === "user"
    ? flags.scope : interactive && await promptYesNo("Install globally for your user account?") ? "user" : "repo";
  const mode = flags.copy
    ? "copy" as const : interactive && !(await promptYesNo("Use symlinks instead of copies where possible?")) ? "copy" as const : "symlink" as const;

  const summary = summarizeSetupRecommendations(targetAgents.map((targetAgent) => ({
    targetAgent, recommendations: recommendSkills(fp, skills, { targetAgent, userIntent, lane, limitPerLane }),
  })));
  const { recommendations } = summary;

  console.log([
    "SkillRanger setup", `Project: ${projectRoot}`, `Targets: ${targetAgents.join(", ")}`, `Scope: ${scope}`, `Mode: ${mode}`,
    ...(summary.targetsWithoutRecommendations.length > 0 ? [`No matching compatible recommendations for: ${summary.targetsWithoutRecommendations.join(", ")}`] : []),
    "", "Detected:",
  ].join("\n"));
  printDetectedSignals(fp, "- ");
  if (!explicitTargets) console.log(`Detected agents: ${detectedAgents.length > 0 ? detectedAgents.join(", ") : "none"}`);
  console.log("");

  if (recommendations.length === 0) {
    const langs = formatSignalNames(fp.languages, "unknown");
    const types = fp.projectTypes.map((p) => p.type).join(", ") || "unknown";
    const domains = listDomainPacks().map((d) => d.manifest.id).join(", ") || "frontend";
    console.log(`No recommendations found for detected languages (${langs}) and project types (${types}). Available bundled domains: ${domains}. No files were changed.`);
    return;
  }

  const sel = autoConfirm
    ? { cancelled: false, selected: recommendations }
    : await promptToggleList({
        helperText: toggleHint, items: recommendations, initialSelected: recommendations, title: "Recommended skills:",
        label: (r: Recommendation) => `${r.skillId.padEnd(36)} ${(r.category ?? r.lane ?? "implementation").padEnd(18)} score ${r.score.toFixed(3)}  risk ${r.riskLevel}`,
      });
  if (sel.cancelled) { console.log("Cancelled. No files were changed."); return; }
  const selectedIds = sel.selected.map((r) => r.skillId);
  if (selectedIds.length === 0) { console.log("No skills selected. No files were changed."); return; }
  console.log([`Selected ${selectedIds.length} skills:`, ...selectedIds.map((id) => `- ${id}`)].join("\n"));

  const selectedSkills: Array<{ skill: RegistrySkill; targetAgents: SetupAgentType[] }> = [];
  const plans: InstallPlan[] = [];
  for (const skillId of selectedIds) {
    const skill = await findSkill(skillId, registryRoot);
    if (!skill) throw new Error(`Skill not found: ${skillId}`);
    const compatibleTargets = summary.targetsBySkillId.get(skillId) ?? [];
    selectedSkills.push({ skill, targetAgents: compatibleTargets });
    for (const targetAgent of compatibleTargets) plans.push(await getAdapter(targetAgent).planInstall(skill, { projectRoot, targetAgent, scope, dryRun: true, mode }));
  }
  const useAgentCtx = scope === "repo" && !flags["no-agent-context"];
  const agentCtxPlan = useAgentCtx ? await planSkillRangerAgentContext(projectRoot) : undefined;
  console.log("\nPlanned changes:");
  printPathList("Would write:", projectRoot, [...plans.flatMap((p) => p.writes), ...(agentCtxPlan?.changed ? [agentCtxPlan.path] : [])]);
  printPathList("Would update:", projectRoot, [...new Set(plans.flatMap((p) => p.lockfileUpdates))]);
  for (const w of plans.flatMap((p) => p.warnings)) console.log(`Warning: ${w}`);

  const reports = await Promise.all(selectedSkills.map(({ skill }) => auditSkill(skill)));
  console.log(["\nAudit summary:", ...reports.map((r) => `- ${r.skillId}: risk ${r.riskLevel}, ${r.findings.length} ${r.findings.length === 1 ? "finding" : "findings"}`)].join("\n"));

  if (!autoConfirm && !(await promptYesNo("Install selected skills into this project?"))) { console.log("Cancelled. No files were changed."); return; }

  console.log(`Installing ${selectedSkills.length} skills...`);
  const applied: InstallPlan[] = [];
  for (const { skill, targetAgents: targets } of selectedSkills) {
    for (const targetAgent of targets) {
      try {
        applied.push((await getAdapter(targetAgent).applyInstall(skill, { projectRoot, targetAgent, scope, dryRun: false, mode })).plan);
        console.log(`Installed ${skill.manifest.id} for ${targetAgent}`);
      } catch (error) {
        console.error(`Failed to install ${skill.manifest.id} for ${targetAgent}: ${error instanceof Error ? error.message : String(error)}`);
        if (applied.length > 0) console.error(`Partial install occurred. Inspect installed skills with: skillranger installed ${projectRoot}`);
        process.exitCode = 1;
        return;
      }
    }
  }
  const agentCtxRes = useAgentCtx ? await upsertSkillRangerAgentContext(projectRoot) : undefined;
  console.log("");
  printPathList("Wrote:", projectRoot, [...applied.flatMap((p) => p.writes), ...(agentCtxRes?.changed ? [agentCtxRes.path] : [])]);
  printPathList("Updated:", projectRoot, [...new Set(applied.flatMap((p) => p.lockfileUpdates))]);
  console.log(`Done. Installed ${applied.length} skills.`);
  if (process.stdout.isTTY && !process.env.CI) console.log("\nSkillRanger: https://github.com/Narek-Khachikyan/SkillRanger");
};

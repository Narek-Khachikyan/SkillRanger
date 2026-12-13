import path from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import { scanProject } from "../scanner/index.ts";
import {
  compileDesignFile, createBrowserObservationPlan, createDesignBriefScaffold,
  executeBrowserObservationPlan, loadFrontendRecipes, readJsonArtifact, recommendFrontendRecipe,
  validateDesignBrief, validateDesignDirection, validateDesignResult, validateFrontendSourceFiles,
  type BrowserObservation, type DesignBrief, type DesignDirection,
} from "../domains/frontend/design/index.ts";
import { createRepairRequest } from "../runtime/verification.ts";
import type { VerificationReport } from "../runtime/types.ts";
import {
  asCapabilities, asPositiveInteger, asString, hasHard, optString, printFindings, printJson, requiredFlag,
  type CommandArgs, type Flags,
} from "./helpers.ts";

const readBrief = (flags: Flags) => readJsonArtifact<DesignBrief>(requiredFlag(flags.brief, "--brief"));

const designCommands: Record<string, (args: CommandArgs) => Promise<void>> = {
  "design:brief": async ({ positionals, flags }) => {
    const requiredStates = optString(flags.states)?.split(",").map((s) => s.trim()).filter(Boolean);
    if (flags.states !== undefined && (!requiredStates || requiredStates.length === 0)) throw new Error("--states requires at least one comma-separated UI state.");
    const brief = createDesignBriefScaffold(await scanProject(path.resolve(positionals[0] ?? ".")), {
      domain: optString(flags.domain), primaryUserOrActor: optString(flags.user), primaryTask: optString(flags.task),
      surfaceType: optString(flags.surface), primaryAction: optString(flags.action), requiredStates,
    });
    const outputPath = optString(flags.output) ? path.resolve(flags.output as string) : undefined;
    if (outputPath) { await mkdir(path.dirname(outputPath), { recursive: true }); await writeFile(outputPath, `${JSON.stringify(brief, null, 2)}\n`, "utf8"); }
    if (flags.json) printJson({ brief, ...(outputPath ? { outputPath } : {}) });
    else if (outputPath) console.log(`Design brief written to ${outputPath}`); else printJson(brief);
  },
  "design:recommend-recipe": async ({ flags }) => {
    const brief = await readBrief(flags);
    const findings = validateDesignBrief(brief);
    const ok = !hasHard(findings);
    const recommendations = ok ? recommendFrontendRecipe(brief, await loadFrontendRecipes()) : [];
    if (flags.json) printJson({ ok, findings, recommendations });
    else if (!ok) for (const f of findings.filter((e) => e.gate === "hard")) console.log(`${f.code}: ${f.message} ${f.remediation}`);
    else recommendations.forEach((r, i) => console.log(`${i + 1}. ${r.recipe.id}  score ${r.score.toFixed(3)}  ${r.reasons.join("; ")}`));
    if (!ok) process.exitCode = 1;
  },
  "design:observe": async ({ flags }) => {
    const brief = await readBrief(flags);
    const baseUrl = asString(flags["base-url"], "");
    if (!baseUrl) throw new Error("--base-url is required with design:observe.");
    const commandTemplate = asString(flags.command, "");
    if (!commandTemplate) throw new Error("--command is required with design:observe.");
    const outputPath = path.resolve(asString(flags.output, path.join(".design", "observations.json")));
    const plan = createBrowserObservationPlan({ brief, baseUrl, route: asString(flags.route, "/"), outputDir: path.dirname(outputPath) });
    const observations = await executeBrowserObservationPlan({ plan, commandTemplate, outputPath, projectRoot: path.resolve(asString(flags.project, ".")) });
    if (flags.json) printJson({ outputPath, plan, observations }); else console.log(`Browser observations written to ${outputPath}`);
  },
  "design:validate": async ({ flags }) => {
    const brief = await readBrief(flags);
    const direction = optString(flags.direction) ? await readJsonArtifact<DesignDirection>(path.resolve(flags.direction as string)) : undefined;
    const result = direction ? validateDesignResult({ workflowId: "frontend.design-generation", brief, direction, capabilities: [] }) : { findings: validateDesignBrief(brief) };
    const ok = !hasHard(result.findings);
    if (flags.json) printJson({ ok, ...result }); else printFindings(result.findings);
    if (!ok) process.exitCode = 1;
  },
  "design:validate-source": async ({ positionals, flags }) => {
    const files = asString(flags.files, "").split(",").map((f) => f.trim()).filter(Boolean);
    if (files.length === 0) throw new Error("--files is required with design:validate-source.");
    const findings = await validateFrontendSourceFiles(files, { projectRoot: path.resolve(positionals[0] ?? "."), semanticTokensPresent: Boolean(flags["semantic-tokens"]) });
    const ok = !hasHard(findings);
    if (flags.json) printJson({ ok, findings }); else printFindings(findings);
    if (!ok) process.exitCode = 1;
  },
  "design:verify": async ({ flags }) => {
    const brief = await readBrief(flags);
    const direction = await readJsonArtifact<DesignDirection>(requiredFlag(flags.direction, "--direction"));
    const obs: unknown = optString(flags.observations) ? await readJsonArtifact<unknown>(path.resolve(flags.observations as string)) : [];
    if (!Array.isArray(obs)) throw new Error("--observations must contain a JSON array of BrowserObservation objects. UiEvidenceBundle is consumed by verify_visual_result, not design:verify.");
    const result = validateDesignResult({
      workflowId: "frontend.design-generation", brief, direction, observations: obs as BrowserObservation[],
      capabilities: asCapabilities(flags.capabilities), iteration: asPositiveInteger(flags.iteration, "--iteration") ?? 0,
    });
    if (flags.json) printJson(result.report); else { console.log(`Outcome: ${result.report.outcome}`); printFindings(result.findings); }
    if (["failed", "blocked"].includes(result.report.outcome)) process.exitCode = 1;
  },
  "design:repair": async ({ flags }) => {
    const req = createRepairRequest(await readJsonArtifact<VerificationReport>(requiredFlag(flags.report, "--report")), asPositiveInteger(flags["max-iterations"], "--max-iterations") ?? 3);
    if (flags.json) printJson(req);
    else if (req.stopReason) console.log(`Repair stopped: ${req.stopReason}`);
    else for (const instruction of req.instructions) console.log(`- ${instruction}`);
  },
  "design:compile": async ({ flags }) => {
    const brief = await readBrief(flags);
    const direction = await readJsonArtifact<DesignDirection>(requiredFlag(flags.direction, "--direction"));
    const report = optString(flags.report) ? await readJsonArtifact<VerificationReport>(path.resolve(flags.report as string)) : undefined;
    const findings = [...validateDesignBrief(brief), ...validateDesignDirection(brief, direction)];
    if (hasHard(findings)) { if (flags.json) printJson({ ok: false, findings }); else printFindings(findings); process.exitCode = 1; return; }
    const result = await compileDesignFile({ brief, direction, report, outputPath: path.resolve(asString(flags.output, path.join(".design", "DESIGN.md"))) });
    if (flags.json) printJson({ outputPath: result.outputPath, bytes: result.bytes }); else console.log(`Design contract written to ${result.outputPath}`);
  },
};

export const handleDesignCliCommand = async (args: CommandArgs): Promise<boolean> => {
  const handler = designCommands[args.command];
  if (!handler) return false;
  await handler(args);
  return true;
};

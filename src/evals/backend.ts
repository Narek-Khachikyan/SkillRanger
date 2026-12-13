import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocalRegistry } from "../registry/index.ts";
import { recommendSkills } from "../recommender/index.ts";
import { scanProject } from "../scanner/index.ts";
import { defaultRegistryRoot } from "../paths.ts";

export type BackendEvalLocale = "en" | "ru" | "all";
export type BackendTriggerPrompt = {
  id: string; kind: "should-trigger" | "should-not-trigger" | "ambiguous"; expectedSkill?: string;
  routingExpected?: { expectedSkill?: string; acceptableAlternates?: string[]; shouldNotTrigger?: boolean }; text: string;
};
export type BackendEvalSuite = {
  schemaVersion: "1.0"; name: string; targetCounts: { triggerPrompts: number; taskEvals: number };
  triggerPrompts: BackendTriggerPrompt[];
  taskEvals?: Array<{ id: string; kind: string; expectedSkill: string; text: string }>;
  taskBands?: Array<unknown>; scoring?: unknown;
  skillSlices?: Array<{ id: string; skillId: string; taskIds: string[]; triggerPromptIds?: string[] }>;
};

const cyrillicRe = /\p{Script=Cyrillic}/u;
const latinRe = /\p{Script=Latin}/u;

export const loadBackendEvalSuite = async (suitePath = "evals/backend/suite.json"): Promise<BackendEvalSuite> =>
  JSON.parse(await readFile(suitePath, "utf8")) as BackendEvalSuite;

export const runBackendRoutingEval = async (options: {
  projectRoot: string; targetAgent?: string; registryRoot?: string; locale?: BackendEvalLocale;
}) => {
  const targetAgent = options.targetAgent ?? "codex", locale = options.locale ?? "all";
  const [suite, fingerprint, skills] = await Promise.all([
    loadBackendEvalSuite(), scanProject(options.projectRoot), loadLocalRegistry(options.registryRoot ?? defaultRegistryRoot),
  ]);
  const selected = suite.triggerPrompts.filter((p) =>
    locale === "all" ? true : locale === "ru" ? cyrillicRe.test(p.text) : latinRe.test(p.text) && !cyrillicRe.test(p.text),
  );
  let passed = 0, failed = 0;
  const failures: Array<{ id: string; expected: string; actual: string | null }> = [];
  for (const p of selected) {
    const isNoTrigger = p.routingExpected?.shouldNotTrigger === true || p.kind === "should-not-trigger";
    const expected = p.routingExpected?.expectedSkill ?? p.expectedSkill;
    if (!isNoTrigger && !expected) continue;
    const recs = recommendSkills(fingerprint, skills, { targetAgent, userIntent: p.text }).filter((r) => r.skillId.startsWith("backend."));
    const actual = recs[0]?.skillId ?? null;
    if (isNoTrigger) {
      if (recs.length === 0) passed += 1;
      else { failed += 1; failures.push({ id: p.id, expected: "no backend", actual }); }
    } else if (actual && (p.routingExpected?.acceptableAlternates ?? [expected!]).includes(actual)) {
      passed += 1;
    } else {
      failed += 1; failures.push({ id: p.id, expected: expected!, actual });
    }
  }
  return { suiteName: suite.name, locale, total: selected.length, passed, failed, failures, suiteTarget: suite.targetCounts.triggerPrompts };
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const localeArg = args.find((a) => a === "--locale" || a.startsWith("--locale="));
  const rawLocale = localeArg?.includes("=") ? localeArg.split("=")[1] : localeArg ? args[args.indexOf(localeArg) + 1] : undefined;
  const locale: BackendEvalLocale = rawLocale === "en" || rawLocale === "ru" || rawLocale === "all" ? rawLocale : "all";
  const projIdx = args.indexOf("--project");
  const projectRoot = path.resolve(projIdx !== -1 && args[projIdx + 1] ? args[projIdx + 1] : "fixtures/next-react-ts");
  const result = await runBackendRoutingEval({ projectRoot, locale });
  if (args.includes("--json")) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Backend eval (${locale}): ${result.passed}/${result.total} passed`);
    for (const f of result.failures) console.log(`- ${f.id}: expected ${f.expected}, actual ${f.actual}`);
  }
  if (result.failed > 0) process.exitCode = 1;
}

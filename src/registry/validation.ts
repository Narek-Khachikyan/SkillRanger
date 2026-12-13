import { existsSync } from "node:fs";
import path from "node:path";
import { skillLanes, type EvaluationStatus, type RiskLevel, type SkillLane, type SkillManifest } from "../types.ts";
import { objectDepth, routerMetadataLimits, validateEnvironmentSignal, validateMetadataArray } from "../router/metadata.ts";
import { taskActionIds, type RouterSkillRole, type TaskAction } from "../router/types.ts";

export type RegistryValidationIssue = { path: string; message: string };
export class RegistryValidationError extends Error {
  issues: RegistryValidationIssue[];
  constructor(message: string, issues: RegistryValidationIssue[]) { super(message); this.name = "RegistryValidationError"; this.issues = issues; }
}

const riskLevels = new Set<RiskLevel>(["low", "medium", "high", "block"]);
const compatLevels = new Set(["native", "convertible", "packageable", "unsupported"]);
const installScopes = new Set(["repo", "user"]);
const evalStatuses = new Set<EvaluationStatus>(["none", "trigger-eval", "task-eval", "real-project-smoke", "curated"]);
const skillLaneSet = new Set<SkillLane>(skillLanes);
const idPattern = /^[a-z0-9][a-z0-9._-]+$/, slugPattern = /^[a-z0-9][a-z0-9._-]*$/;
const sharedContractPattern = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/, reportFieldPattern = /^[a-z][a-zA-Z0-9._-]*$/;
const qualityScoreFields = ["usefulness", "triggerSpecificity", "progressiveDisclosure", "verifiability", "maintainability", "portability"];
const routerRoles = new Set<RouterSkillRole>(["environment", "primary", "companion", "verification", "agent-context"]);
const taskActions = new Set<TaskAction>(taskActionIds);
const routingFields = new Set([
  "lane", "category", "roles", "domains", "actions", "artifactTypes", "intentTags",
  "technologyTags", "environmentSignals", "qualityGoals", "requiredCapabilities", "optionalCapabilities", "complements",
]);
const routerMetadataFields = [...routingFields].filter((f) => f !== "lane" && f !== "category");
const execV1Fields = ["contractVersion", "inputSchema", "outputSchema", "workflow", "gates", "evals", "modelProfiles"] as const;
const execV2Fields = ["contractVersion", "contract", "inputSchema", "outputSchema", "evals", "modelProfiles"] as const;
const allowedExecFields = new Set<string>([...execV1Fields, "contract", "sharedContracts"]);
const allowedProfiles = new Set(["constrained", "standard", "advanced"]);
const renderedCaps = new Set(["browser", "screenshots", "lighthouse", "measurement"]);
const OVERSIZED_THRESHOLD = 200;

type ValidationContext = { folderName?: string; registryRoot?: string; skillRoot?: string; skillText?: string };

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const isStrArr = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isScore = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const isDate = (v: unknown) => typeof v === "string" && !Number.isNaN(Date.parse(v));
const hasTraversal = (v: string) => v.replace(/\\/g, "/").split("/").includes("..");
const normRel = (v: string) => v.replace(/\\/g, "/").replace(/^\.\//, "");
const isSafeRel = (v: unknown): v is string => isNonEmpty(v) && !path.isAbsolute(v) && !hasTraversal(v);
const tokenize = (v: string) => new Set(v.toLowerCase().split(/[^a-z0-9]+/).map((p) => p.trim()).filter((p) => p.length > 2));
const tokenOverlap = (a: string, b: string) => {
  const lt = tokenize(a), rt = tokenize(b);
  if (lt.size === 0 || rt.size === 0) return 0;
  let hits = 0;
  for (const t of lt) if (rt.has(t)) hits += 1;
  return hits / Math.max(lt.size, rt.size);
};

export const parseSkillFrontmatter = (skillText: string) => {
  const norm = skillText.replace(/\r\n/g, "\n");
  if (!norm.startsWith("---\n")) return { frontmatter: undefined, issues: [{ path: "SKILL.md.frontmatter", message: "SKILL.md must start with frontmatter." }] };
  const close = norm.indexOf("\n---", 4);
  if (close === -1) return { frontmatter: undefined, issues: [{ path: "SKILL.md.frontmatter", message: "SKILL.md frontmatter must be closed with ---." }] };
  const issues: RegistryValidationIssue[] = [], frontmatter: { name?: string; description?: string } = {};
  for (const [i, line] of norm.slice(4, close).split("\n").entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sep = trimmed.indexOf(":");
    if (sep <= 0) { issues.push({ path: `SKILL.md.frontmatter:${i + 2}`, message: "Frontmatter entries must use key: value syntax." }); continue; }
    const key = trimmed.slice(0, sep).trim(), val = trimmed.slice(sep + 1).trim().replace(/^['"]|['"]$/g, "");
    if (key === "name" || key === "description") {
      if (frontmatter[key] !== undefined) issues.push({ path: `SKILL.md.frontmatter.${key}`, message: "Duplicate frontmatter key." });
      frontmatter[key] = val;
    }
  }
  if (!frontmatter.name) issues.push({ path: "SKILL.md.frontmatter.name", message: "Frontmatter must include name." });
  if (!frontmatter.description) issues.push({ path: "SKILL.md.frontmatter.description", message: "Frontmatter must include description." });
  return { frontmatter, issues };
};

export const validateSkillManifest = (input: unknown, context: ValidationContext = {}): RegistryValidationIssue[] => {
  if (!isRec(input)) return [{ path: "$", message: "Manifest must be a JSON object." }];
  const issues: RegistryValidationIssue[] = [];
  const add = (p: string, message: string) => issues.push({ path: p, message });
  const addIf = (cond: boolean, p: string, message: string) => { if (cond) add(p, message); };
  const reqStr = (obj: Record<string, unknown>, k: string, p = k) => addIf(!isNonEmpty(obj[k]), p, "Must be a non-empty string.");
  const reqStrs = (obj: Record<string, unknown>, k: string, p = k) => addIf(!isStrArr(obj[k]), p, "Must be an array of strings.");
  const optRec = (k: string, fn: (r: Record<string, unknown>) => void) => {
    if (input[k] !== undefined) { if (!isRec(input[k])) add(k, "Must be an object when present."); else fn(input[k]); }
  };

  addIf(objectDepth(input) > routerMetadataLimits.maxObjectDepth, "$", `Manifest object depth must not exceed ${routerMetadataLimits.maxObjectDepth}.`);
  for (const k of ["id", "name", "displayName", "description", "version", "license"]) reqStr(input, k);
  for (const k of ["stackTags", "taskTags", "supportedAgents", "scripts", "dependencies", "installTargets", "conflictsWith", "supersedes"]) reqStrs(input, k);
  addIf(typeof input.id === "string" && (!idPattern.test(input.id) || hasTraversal(input.id)), "id", "Must be a safe registry id like domain.skill-name.");
  addIf(typeof input.name === "string" && (!slugPattern.test(input.name) || input.name === "." || input.name === ".." || hasTraversal(input.name)), "name", "Must be a safe install slug.");
  addIf(Boolean(context.folderName && typeof input.id === "string" && input.id !== context.folderName), "id", `Must match skill folder name (${context.folderName}).`);

  if (context.skillText) {
    const { frontmatter, issues: fmIssues } = parseSkillFrontmatter(context.skillText);
    issues.push(...fmIssues);
    addIf(Boolean(frontmatter?.name && typeof input.name === "string" && frontmatter.name !== input.name), "SKILL.md.frontmatter.name", "Must match manifest name.");
    addIf(Boolean(frontmatter?.description && typeof input.description === "string" && tokenOverlap(frontmatter.description, input.description) < 0.6),
      "SKILL.md.frontmatter.description", "Must describe the same intent as manifest description.");
  }
  addIf(typeof input.riskLevel !== "string" || !riskLevels.has(input.riskLevel as RiskLevel), "riskLevel", "Must be one of low, medium, high, block.");

  optRec("routing", (r) => {
    for (const k of Object.keys(r)) addIf(!routingFields.has(k), `routing.${k}`, "Unknown routing property.");
    addIf(typeof r.lane !== "string" || !skillLaneSet.has(r.lane as SkillLane), "routing.lane", "Must be one of framework, design, implementation, qa, or agent-context.");
    addIf(!isNonEmpty(r.category) || !slugPattern.test(r.category) || hasTraversal(r.category), "routing.category", "Must be a non-empty safe category slug.");
    if (!routerMetadataFields.some((f) => r[f] !== undefined)) return;
    for (const f of routerMetadataFields) addIf(r[f] === undefined, `routing.${f}`, "Required when universal router metadata is declared.");
    issues.push(...validateMetadataArray(r.roles, "routing.roles", { allowed: routerRoles }), ...validateMetadataArray(r.domains, "routing.domains"), ...validateMetadataArray(r.actions, "routing.actions", { allowed: taskActions }));
    for (const f of ["artifactTypes", "intentTags", "technologyTags", "qualityGoals", "requiredCapabilities", "optionalCapabilities", "complements"] as const) {
      issues.push(...validateMetadataArray(r[f], `routing.${f}`));
    }
    if (Array.isArray(r.environmentSignals)) {
      addIf(r.environmentSignals.length > routerMetadataLimits.maxArrayItems, "routing.environmentSignals", `Must contain at most ${routerMetadataLimits.maxArrayItems} items.`);
      const seen = new Set<string>();
      r.environmentSignals.forEach((sig, i) => {
        if (typeof sig !== "string") { add(`routing.environmentSignals.${i}`, "Must be a string."); return; }
        const n = sig.normalize("NFKC").toLowerCase();
        addIf(seen.has(n), "routing.environmentSignals", "Values must be unique after NFKC lowercase normalization.");
        seen.add(n);
        issues.push(...validateEnvironmentSignal(sig, `routing.environmentSignals.${i}`));
      });
    } else add("routing.environmentSignals", "Must be an array of strings.");
    if (Array.isArray(r.complements)) r.complements.forEach((id, i) => {
      addIf(id === input.id, `routing.complements.${i}`, "A skill cannot complement itself.");
      addIf(Array.isArray(input.conflictsWith) && input.conflictsWith.includes(id), `routing.complements.${i}`, "A complement cannot also conflict with this skill.");
    });
  });

  if (Array.isArray(input.dependencies) && Array.isArray(input.conflictsWith)) {
    const conflict = input.dependencies.find((id) => (input.conflictsWith as unknown[]).includes(id));
    if (conflict) add("dependencies", `Dependency also appears in conflictsWith: ${conflict}.`);
  }
  for (const k of ["qualityScore", "securityScore"]) addIf(!isScore(input[k]), k, "Must be a number from 0 to 1.");

  optRec("quality", (q) => {
    addIf(q.rubricVersion !== "1.0", "quality.rubricVersion", "Must be 1.0.");
    if (!isRec(q.scores)) { add("quality.scores", "Must be an object."); return; }
    for (const f of [...qualityScoreFields, "safety"]) addIf(!isScore(q.scores[f]), `quality.scores.${f}`, "Must be a number from 0 to 1.");
    if (typeof input.qualityScore === "number" && qualityScoreFields.every((f) => isScore((q.scores as Record<string, unknown>)[f]))) {
      const derived = Number((qualityScoreFields.reduce((sum, f) => sum + ((q.scores as Record<string, number>)[f] ?? 0), 0) / qualityScoreFields.length).toFixed(2));
      addIf(Math.abs(input.qualityScore - derived) > 0.005, "qualityScore", `Must equal derived quality rubric score ${derived.toFixed(2)}.`);
    }
  });

  optRec("evaluation", (ev) => {
    addIf(typeof ev.status !== "string" || !evalStatuses.has(ev.status as EvaluationStatus), "evaluation.status", "Must be one of none, trigger-eval, task-eval, real-project-smoke, or curated.");
    addIf(ev.lastRunAt !== undefined && !isDate(ev.lastRunAt), "evaluation.lastRunAt", "Must be a parseable date string when present.");
    for (const k of ["benchmarkVersion", "evidenceUri"]) addIf(ev[k] !== undefined && !isNonEmpty(ev[k]), `evaluation.${k}`, "Must be a non-empty string when present.");
    addIf(ev.score !== undefined && !isScore(ev.score), "evaluation.score", "Must be a number from 0 to 1 when present.");
  });

  optRec("verification", (v) => {
    addIf(!isStrArr(v.requiredCapabilities) || v.requiredCapabilities.length === 0, "verification.requiredCapabilities", "Must be a non-empty array of strings.");
    addIf(v.fallback !== "unverified" && v.fallback !== "blocked", "verification.fallback", "Must be unverified or blocked.");
  });

  optRec("outputContract", (oc) => {
    const unknown = Object.keys(oc).find((k) => k !== "requiredReportFields");
    if (unknown) add(`outputContract.${unknown}`, "Unknown outputContract property.");
    const fields = oc.requiredReportFields;
    if (!Array.isArray(fields) || fields.length === 0 || fields.length > routerMetadataLimits.maxArrayItems
      || !fields.every((f) => typeof f === "string" && reportFieldPattern.test(f) && !hasTraversal(f))) {
      add("outputContract.requiredReportFields", `Must be a non-empty array of at most ${routerMetadataLimits.maxArrayItems} safe field ids.`);
    } else addIf(new Set(fields).size !== fields.length, "outputContract.requiredReportFields", "Field ids must be unique.");
  });

  optRec("execution", (ex) => {
    const unknown = Object.keys(ex).find((k) => !allowedExecFields.has(k));
    if (unknown) add(`execution.${unknown}`, "Unknown execution property.");
    const structured = [...execV1Fields, "contract"].some((k) => ex[k] !== undefined);
    addIf(!structured && ex.sharedContracts === undefined, "execution", "Must be a complete structured execution contract or declare sharedContracts.");
    if (structured) {
      const isV2 = ex.contractVersion === "2.0";
      for (const k of isV2 ? execV2Fields : execV1Fields) addIf(ex[k] === undefined, `execution.${k}`, "Required for structured execution.");
      addIf(ex.contractVersion !== "1.0" && !isV2, "execution.contractVersion", "Must be 1.0 or 2.0.");
      for (const k of isV2 ? ["contract", "inputSchema", "outputSchema", "workflow", "gates", "evals"] : ["inputSchema", "outputSchema", "workflow", "gates", "evals"]) {
        if (isV2 && (k === "workflow" || k === "gates") && ex[k] === undefined) continue;
        if (!isSafeRel(ex[k])) add(`execution.${k}`, "Must be a safe relative path.");
        else addIf(Boolean(context.skillRoot && !existsSync(path.join(context.skillRoot, ex[k]))), `execution.${k}`, `Referenced file does not exist: ${ex[k]}.`);
      }
      addIf(!isStrArr(ex.modelProfiles) || ex.modelProfiles.length === 0 || !ex.modelProfiles.every((p) => allowedProfiles.has(p)),
        "execution.modelProfiles", "Must contain constrained, standard, or advanced profiles.");
    }
    if (ex.sharedContracts !== undefined) {
      if (!isStrArr(ex.sharedContracts) || ex.sharedContracts.length === 0) add("execution.sharedContracts", "Must be a non-empty array of shared contract ids.");
      else {
        ex.sharedContracts.forEach((c, i) => addIf(!sharedContractPattern.test(c) || hasTraversal(c), `execution.sharedContracts.${i}`, "Must be a safe domain/contract id."));
        addIf(new Set(ex.sharedContracts).size !== ex.sharedContracts.length, "execution.sharedContracts", "Shared contract ids must be unique.");
      }
    }
  });

  if (!isRec(input.source)) add("source", "Must be an object.");
  else {
    for (const k of ["type", "registry", "path"]) reqStr(input.source, k, `source.${k}`);
    if (typeof input.source.path === "string") {
      addIf(path.isAbsolute(input.source.path) || hasTraversal(input.source.path), "source.path", "Must be a relative path without traversal.");
      if (context.registryRoot && context.skillRoot) {
        const exp = normRel(path.relative(path.dirname(context.registryRoot), context.skillRoot));
        addIf(normRel(input.source.path) !== exp, "source.path", `Must point at ${exp}.`);
      }
    }
  }

  optRec("compatibility", (compat) => {
    for (const [agent, entry] of Object.entries(compat)) {
      if (!agent.trim()) { add("compatibility", "Agent keys must be non-empty."); continue; }
      if (!isRec(entry)) { add(`compatibility.${agent}`, "Must be an object."); continue; }
      addIf(typeof entry.level !== "string" || !compatLevels.has(entry.level), `compatibility.${agent}.level`, "Must be native, convertible, packageable, or unsupported.");
      addIf(entry.scopes !== undefined && (!isStrArr(entry.scopes) || !entry.scopes.every((s) => installScopes.has(s))), `compatibility.${agent}.scopes`, "Must be an array of repo/user scopes when present.");
      addIf(entry.adapter !== undefined && !isNonEmpty(entry.adapter), `compatibility.${agent}.adapter`, "Must be a non-empty string when present.");
      addIf(entry.requiresAdapter !== undefined && typeof entry.requiresAdapter !== "boolean", `compatibility.${agent}.requiresAdapter`, "Must be a boolean when present.");
      addIf(entry.requires !== undefined && !isStrArr(entry.requires), `compatibility.${agent}.requires`, "Must be an array of strings when present.");
    }
    if (isStrArr(input.supportedAgents)) for (const a of input.supportedAgents) addIf(!isRec(compat[a]) || compat[a].level !== "native", `compatibility.${a}`, "supportedAgents entries must have native compatibility.");
  });

  if (!isRec(input.permissions)) add("permissions", "Must be an object.");
  else {
    reqStrs(input.permissions, "filesystem", "permissions.filesystem");
    addIf(typeof input.permissions.network !== "boolean", "permissions.network", "Must be a boolean.");
    addIf(typeof input.permissions.shell !== "boolean", "permissions.shell", "Must be a boolean.");
    addIf(input.permissions.writes !== undefined && !isStrArr(input.permissions.writes), "permissions.writes", "Must be an array of strings when present.");
  }

  if (!isRec(input.maintainer)) add("maintainer", "Must be an object.");
  else for (const k of ["name", "trustTier"]) reqStr(input.maintainer, k, `maintainer.${k}`);

  optRec("freshness", (f) => {
    addIf(f.lastReviewedAt !== undefined && !isDate(f.lastReviewedAt), "freshness.lastReviewedAt", "Must be a parseable date string when present.");
    addIf(f.targetFrameworkVersions !== undefined && !isRec(f.targetFrameworkVersions), "freshness.targetFrameworkVersions", "Must be an object when present.");
  });

  return issues;
};

export const extractMarkdownLinks = (skillText: string): Array<{ path: string; lineNumber: number }> => {
  const links: Array<{ path: string; lineNumber: number }> = [];
  for (const [i, line] of skillText.split("\n").entries()) {
    const ref = line.match(/^\[([^\]]+)\]:\s*(\S+)/);
    if (ref) { links.push({ path: ref[2], lineNumber: i + 1 }); continue; }
    for (const m of line.matchAll(/\[([^\]]*)\]\(([^)]+)\)/g)) links.push({ path: m[2], lineNumber: i + 1 });
  }
  return links;
};

const markdownDestination = (raw: string) => {
  const t = raw.trim();
  if (t.startsWith("<")) { const c = t.indexOf(">"); return c === -1 ? t : t.slice(1, c); }
  return t.match(/^(\S+)(?:\s+["'(].*)?$/)?.[1] ?? t;
};

export const validateSkillReferences = (skillText: string, skillRoot: string, materializedSharedContractPaths: ReadonlySet<string> = new Set()): RegistryValidationIssue[] => {
  const issues: RegistryValidationIssue[] = [];
  for (const { path: raw, lineNumber } of extractMarkdownLinks(skillText)) {
    const linkPath = markdownDestination(raw);
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(linkPath) || /^mailto:/i.test(linkPath) || linkPath.startsWith("#")) continue;
    const filePath = linkPath.split(/[?#]/, 1)[0] ?? linkPath;
    if (hasTraversal(filePath)) { issues.push({ path: `SKILL.md:${lineNumber}`, message: `Reference path traversal not allowed: ${filePath}.` }); continue; }
    const resolved = path.resolve(skillRoot, filePath);
    if (!resolved.startsWith(skillRoot + path.sep) && resolved !== skillRoot) { issues.push({ path: `SKILL.md:${lineNumber}`, message: `Reference path escapes skill package: ${linkPath}.` }); continue; }
    const isShared = /^references\/shared\/[a-z0-9][a-z0-9._-]*--[a-z0-9][a-z0-9._-]*\.md$/.test(filePath);
    if (!existsSync(resolved) && !(isShared && materializedSharedContractPaths.has(filePath))) {
      issues.push({ path: `SKILL.md:${lineNumber}`, message: `Reference path does not resolve: ${linkPath}.` });
    }
  }
  return issues;
};

export const validateContentContracts = (skillText: string): RegistryValidationIssue[] => {
  const issues: RegistryValidationIssue[] = [];
  if (!/\bUse\s+(this\s+)?skill\s+(?:when|for|to)\b/i.test(skillText) && !/\bDo\s+not\s+use\b/i.test(skillText)) {
    issues.push({ path: "SKILL.md.content", message: "Must define an explicit trigger/non-trigger boundary (use when / do not use)." });
  }
  for (const h of ["Workflow", "Validation", "Output Contract"]) if (!skillText.includes(`## ${h}`)) issues.push({ path: "SKILL.md.content", message: `Must include a ## ${h} section.` });
  if (!skillText.includes("## References") && !/\bno\s+packaged\s+references?\b/i.test(skillText)) {
    issues.push({ path: "SKILL.md.content", message: "Must include a ## References section or an explicit 'no packaged references' justification." });
  }
  return issues;
};

export const validateLaneAwareContracts = (skillText: string, lane?: string, requiredCapabilities: string[] = []): RegistryValidationIssue[] =>
  (lane === "design" || requiredCapabilities.some((c) => renderedCaps.has(c))) && !/## Verification Outcome/.test(skillText)
    ? [{ path: "SKILL.md.content", message: "Design lane skills and skills that require rendered evidence must include a ## Verification Outcome section." }]
    : [];

export const validateOversizedSkill = (skillText: string): RegistryValidationIssue[] => {
  const lines = skillText.split("\n").length;
  return lines > OVERSIZED_THRESHOLD ? [{ path: "SKILL.md", message: `SKILL.md is ${lines} lines (threshold: ${OVERSIZED_THRESHOLD}). Consider splitting references into separate files.` }] : [];
};

export const validateCrossSkillReferences = (skills: Array<{ manifest: { id: string; conflictsWith: string[] } }>): RegistryValidationIssue[] => {
  const allIds = new Set(skills.map((s) => s.manifest.id));
  return skills.flatMap((s) => s.manifest.conflictsWith.filter((r) => r && !allIds.has(r))
    .map((r) => ({ path: `skills/${s.manifest.id}/skill.manifest.json`, message: `conflictsWith references unknown skill id: ${r}.` })));
};

export const validateSkillContent = (
  skillText: string, skillRoot: string,
  context: { lane?: string; skillId?: string; requiredCapabilities?: string[]; enforceContracts?: boolean; materializedSharedContractPaths?: ReadonlySet<string> } = {},
): RegistryValidationIssue[] => {
  const issues = validateSkillReferences(skillText, skillRoot, context.materializedSharedContractPaths);
  return context.enforceContracts === false ? issues : [
    ...issues, ...validateContentContracts(skillText), ...validateLaneAwareContracts(skillText, context.lane, context.requiredCapabilities),
    ...(context.skillId ? validateOversizedSkill(skillText) : []),
  ];
};

export const assertValidSkillManifest = (input: unknown, manifestPath: string, context: ValidationContext = {}): SkillManifest => {
  const issues = validateSkillManifest(input, context);
  if (issues.length > 0) throw new RegistryValidationError(`Invalid skill manifest at ${manifestPath}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`, issues);
  return input as SkillManifest;
};

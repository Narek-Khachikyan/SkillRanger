import path from "node:path";
import { skillLanes, type ProjectFingerprint, type SkillLane } from "../types.ts";

export type FlagValue = string | boolean | undefined;
export type Flags = Record<string, string | boolean>;
export type CommandArgs = {
  command: string;
  positionals: string[];
  flags: Flags;
  registryRoot: string;
};

export const asString = (v: FlagValue, fallback: string) => (typeof v === "string" ? v : fallback);
export const optString = (v: FlagValue) => (typeof v === "string" ? v : undefined);
export const printJson = (v: unknown) => console.log(JSON.stringify(v, null, 2));
export const hasHard = (findings: Array<{ gate?: string }>) => findings.some((f) => f.gate === "hard");

export const printFindings = (findings: Array<{ severity: string; code: string; message: string }>) => {
  for (const f of findings) console.log(`[${f.severity}] ${f.code}: ${f.message}`);
};

export const requiredFlag = (v: FlagValue, name: string) => {
  if (typeof v !== "string" || v.trim() === "") throw new Error(`${name} requires a path.`);
  return path.resolve(v);
};

export const asSkillLane = (v: FlagValue): SkillLane | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === "string" && skillLanes.includes(v as SkillLane)) return v as SkillLane;
  throw new Error(`--lane must be one of ${skillLanes.join(", ")}.`);
};

export const asPositiveInteger = (v: FlagValue, flagName: string): number | undefined => {
  if (v === undefined) return undefined;
  if (typeof v === "string" && Number.isInteger(Number(v)) && Number(v) >= 1) return Number(v);
  throw new Error(`${flagName} must be a positive integer.`);
};

export const asCapabilities = (v: FlagValue) => {
  if (v === undefined) return [];
  if (typeof v !== "string") throw new Error("--capabilities must be a comma-separated list of capability names.");
  const caps = v.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean);
  if (caps.length === 0) throw new Error("--capabilities must include at least one capability name.");
  return caps;
};

export const formatProjectPath = (projectRoot: string, filePath: string) => {
  const rel = path.relative(projectRoot, filePath);
  return rel && !rel.startsWith("..") ? rel : filePath;
};

export const printPathList = (heading: string, projectRoot: string, files: string[]) =>
  console.log([heading, ...files.map((f) => `- ${formatProjectPath(projectRoot, f)}`)].join("\n"));

export const formatSignalNames = (items: Array<{ name: string }>, empty = "none detected") =>
  items.map((i) => i.name).join(", ") || empty;

export const printDetectedSignals = (fp: ProjectFingerprint, bullet = "") => {
  console.log([
    `${bullet}Types: ${fp.projectTypes.map((t) => t.type).join(", ") || "unknown"}`,
    `${bullet}Languages: ${formatSignalNames(fp.languages, bullet ? "none detected" : "unknown")}`,
    `${bullet}Frameworks: ${formatSignalNames(fp.frameworks)}`,
    `${bullet}Styling: ${formatSignalNames(fp.styling)}`,
    `${bullet}Testing: ${formatSignalNames(fp.testing)}`,
    ...fp.warnings.map((w) => `Warning: ${w}`),
  ].join("\n"));
};

import path from "node:path";
import type { TaskAction } from "./types.ts";
import { canonical, isCanonicalId } from "./canonical.ts";

export type CanonicalSkillRoutingDocument = {
  skillId: string;
  domains: string[];
  canonical: { actions: TaskAction[]; artifactTypes: string[]; intentTags: string[]; technologyTags: string[]; qualityGoals: string[] };
};

export const canonicalSkillRoutingDocument = (skill: {
  id: string; domains: string[]; actions: TaskAction[]; artifactTypes: string[];
  intentTags: string[]; technologyTags: string[]; qualityGoals: string[];
}): CanonicalSkillRoutingDocument => ({
  skillId: skill.id,
  domains: [...skill.domains],
  canonical: {
    actions: [...skill.actions], artifactTypes: [...skill.artifactTypes], intentTags: [...skill.intentTags],
    technologyTags: [...skill.technologyTags], qualityGoals: [...skill.qualityGoals],
  },
});

export const isCoreDomainSkill = (domains: Iterable<string>) => [...domains].some((d) => canonical(d) === "core");

export const routerMetadataLimits = {
  maxArrayItems: 64, maxTokenBytes: 128, maxEnvironmentSignalBytes: 256,
  maxManifestBytes: 256_000, maxObjectDepth: 16, maxDomainPacks: 64,
} as const;

export type MetadataValidationIssue = { path: string; message: string };
const environmentOperators = new Set(["tag", "framework", "language", "testing", "infrastructure", "dependency", "file"]);

export const normalizeMetadataToken = (value: string) => value.normalize("NFKC").toLowerCase();

export const validateMetadataArray = (
  value: unknown, at: string, options: { allowed?: ReadonlySet<string>; canonicalTokens?: boolean } = {},
): MetadataValidationIssue[] => {
  if (!Array.isArray(value) || value.some((e) => typeof e !== "string")) return [{ path: at, message: "Must be an array of strings." }];
  const issues: MetadataValidationIssue[] = [];
  if (value.length > routerMetadataLimits.maxArrayItems) issues.push({ path: at, message: `Must contain at most ${routerMetadataLimits.maxArrayItems} items.` });
  const seen = new Set<string>();
  value.forEach((entry, i) => {
    const token = normalizeMetadataToken(entry);
    if (Buffer.byteLength(entry, "utf8") > routerMetadataLimits.maxTokenBytes) issues.push({ path: `${at}.${i}`, message: `Token must be at most ${routerMetadataLimits.maxTokenBytes} UTF-8 bytes.` });
    if (!entry || (options.canonicalTokens !== false && !isCanonicalId(entry))) issues.push({ path: `${at}.${i}`, message: "Must be a canonical metadata token." });
    if (options.allowed && !options.allowed.has(entry)) issues.push({ path: `${at}.${i}`, message: "Contains an unsupported value." });
    if (seen.has(token)) issues.push({ path: at, message: "Values must be unique after NFKC lowercase normalization." });
    seen.add(token);
  });
  return issues;
};

export const validateEnvironmentSignal = (value: string, at: string): MetadataValidationIssue[] => {
  const issues: MetadataValidationIssue[] = [];
  if (Buffer.byteLength(value, "utf8") > routerMetadataLimits.maxEnvironmentSignalBytes) {
    issues.push({ path: at, message: `Expression must be at most ${routerMetadataLimits.maxEnvironmentSignalBytes} UTF-8 bytes.` });
  }
  const sep = value.indexOf(":");
  const operator = sep > 0 ? value.slice(0, sep) : "";
  const operand = sep > 0 ? value.slice(sep + 1) : "";
  if (!environmentOperators.has(operator)) return [...issues, { path: at, message: "Contains an unsupported environment signal operator." }];
  if (!operand || path.posix.isAbsolute(operand) || path.win32.isAbsolute(operand) || operand.replace(/\\/g, "/").split("/").includes("..") || /[{}]/.test(operand) || operand.includes("$(") || operand.includes("`")) {
    return [...issues, { path: at, message: "Contains an unsafe environment signal operand." }];
  }
  const valid = operator === "file" ? /^[a-zA-Z0-9_@*?./-]+$/.test(operand) : /^[a-z0-9@][a-z0-9@._/+:-]*$/.test(operand);
  if (!valid) issues.push({ path: at, message: "Contains an invalid environment signal operand." });
  return issues;
};

export const objectDepth = (value: unknown): number => {
  if (value === null || typeof value !== "object") return 0;
  const pending: Array<{ value: object; depth: number }> = [{ value, depth: 1 }];
  const visited = new WeakSet<object>();
  let max = 0;
  while (pending.length) {
    const cur = pending.pop()!;
    if (visited.has(cur.value)) continue;
    visited.add(cur.value);
    max = Math.max(max, cur.depth);
    if (max > routerMetadataLimits.maxObjectDepth) return max;
    for (const child of Array.isArray(cur.value) ? cur.value : Object.values(cur.value)) {
      if (child !== null && typeof child === "object") pending.push({ value: child, depth: cur.depth + 1 });
    }
  }
  return max;
};

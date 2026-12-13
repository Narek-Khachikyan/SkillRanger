import type { Result } from "../../runtime/strict/core-validators.ts";
import type { DomainValidatorProjection } from "../types.ts";
import { validateFrontendSources } from "./design/source-validation.ts";

export const sourceGateSlugs = ["no-dynamic-tailwind-classes", "raw-colors-reviewed", "repeated-class-bundles-reviewed"];
export const gateSlug = (gateId: string) => gateId.slice(gateId.lastIndexOf("/") + 1);

const quotedPathEnd = (value: string, start: number) => {
  if (value[start] !== "\"") return undefined;
  for (let i = start + 1; i < value.length; i += 1) {
    if (value[i] === "\\") i += 1;
    else if (value[i] === "\"") return i + 1;
  }
  return undefined;
};

const validFileHeader = (line: string, prefix: "--- " | "+++ ") => {
  if (!line.startsWith(prefix)) return false;
  const value = line.slice(prefix.length);
  if (value.startsWith("\"")) {
    const end = quotedPathEnd(value, 0);
    return end !== undefined && end !== 2 && (end === value.length || value[end] === "\t");
  }
  const tab = value.indexOf("\t");
  const filePath = tab === -1 ? value : value.slice(0, tab);
  return filePath !== "" && !/[\r\n]/.test(filePath);
};

const diffPathEnd = (value: string, start: number) => {
  if (value[start] === "\"") return quotedPathEnd(value, start);
  let i = start;
  while (i < value.length && !/\s/.test(value[i])) i += 1;
  return i === start ? undefined : i;
};

const diffHeader = (line: string) => {
  if (!line.startsWith("diff --git ")) return false;
  const oldEnd = diffPathEnd(line, 11);
  if (oldEnd === undefined || line[oldEnd] !== " ") return false;
  let cursor = oldEnd;
  while (line[cursor] === " ") cursor += 1;
  return diffPathEnd(line, cursor) === line.length;
};

const hunkHeader = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/;
const noNewlineMarker = "\\ No newline at end of file";

const parseUnifiedDiffAddedContent = (content: string) => {
  const lines = content.split(/\r?\n/);
  const added: string[] = [];
  let i = 0;
  let files = 0;
  while (i < lines.length) {
    if (lines.slice(i).every((l) => l === "")) break;
    if (diffHeader(lines[i])) {
      i += 1;
      while (i < lines.length && !validFileHeader(lines[i], "--- ")) {
        if (diffHeader(lines[i]) || hunkHeader.test(lines[i])) return undefined;
        i += 1;
      }
    }
    if (!validFileHeader(lines[i] ?? "", "--- ") || !validFileHeader(lines[i + 1] ?? "", "+++ ")) return undefined;
    files += 1;
    i += 2;
    let hunks = 0;
    while (i < lines.length) {
      const header = hunkHeader.exec(lines[i]);
      if (!header) break;
      hunks += 1;
      let oldRem = header[1] === undefined ? 1 : Number(header[1]);
      let newRem = header[2] === undefined ? 1 : Number(header[2]);
      i += 1;
      while (oldRem > 0 || newRem > 0) {
        const line = lines[i];
        if (line === undefined) return undefined;
        const p = line[0];
        if (p === " ") { oldRem -= 1; newRem -= 1; }
        else if (p === "-") oldRem -= 1;
        else if (p === "+") { newRem -= 1; added.push(line.slice(1)); }
        else return undefined;
        if (oldRem < 0 || newRem < 0) return undefined;
        const markerApplies = p === "-" ? oldRem === 0 : p === "+" ? newRem === 0 : oldRem === 0 && newRem === 0;
        i += 1;
        if (lines[i] === noNewlineMarker) {
          if (!markerApplies || lines[++i] === noNewlineMarker) return undefined;
        }
      }
    }
    if (hunks === 0) return undefined;
    if (i < lines.length && lines[i] !== "" && !diffHeader(lines[i]) && !validFileHeader(lines[i], "--- ")) return undefined;
  }
  return files > 0 ? added.join("\n") : undefined;
};

export const deriveTailwindSourceResults = (content: string): Record<string, Result> => {
  const findings = validateFrontendSources([{ path: "implementation.diff", content: parseUnifiedDiffAddedContent(content) ?? content }], { semanticTokensPresent: true });
  return {
    "no-dynamic-tailwind-classes": { passed: !findings.some(({ code, gate }) => code === "tailwind-dynamic-class" && gate === "hard") },
    "raw-colors-reviewed": { passed: !findings.some(({ code }) => code === "design-system-raw-color") },
    "repeated-class-bundles-reviewed": { passed: !findings.some(({ code }) => code === "tailwind-conflicting-utilities") },
  };
};

export const evaluateTailwindSource = (projection: DomainValidatorProjection): Result => {
  const slug = gateSlug(projection.gateId);
  if (!sourceGateSlugs.includes(slug)) return { passed: false, message: `Tailwind source check failed ${slug}.` };
  const reviews = Array.isArray(projection.sourceReview) ? projection.sourceReview.filter((c): c is string => typeof c === "string") : [];
  const failed = reviews.map((c) => deriveTailwindSourceResults(c)).find((r) => r[slug]?.passed !== true)?.[slug];
  return failed ?? (reviews.length > 0 ? { passed: true } : { passed: false, message: "No implementation diff evidence was staged." });
};

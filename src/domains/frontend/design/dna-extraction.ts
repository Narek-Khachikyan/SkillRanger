import type { VerificationFinding } from "../../../runtime/types.ts";
import { hasOnlyKeys, isRecord, isStringArray, makeFinding, nonEmpty } from "./validate-utils.ts";

export type ReferenceDnaOwnership = "user-owned" | "product-local" | "competitor-inspiration" | "unknown";

export type ReferenceDnaReference = {
  source: string;
  kind: "screenshot" | "mock" | "figma-brief" | "design-spec";
  ownership: ReferenceDnaOwnership;
};

export type ReferenceDnaArtifact = {
  schemaVersion: "1.0";
  reference: ReferenceDnaReference;
  macrostructure: { name: string; evidence: string };
  typePairing: { displayVoice: string; bodyVoice: string; evidence: string };
  colourAnchor: { paperBand: string; displayStyle: string; accentHue: string; evidence: string };
  evidence: Record<"observed" | "inferred" | "assumed" | "unknown", Array<{ statement: string; source?: string }>>;
  boundary: { attributesExtracted: string[]; protectedExpressionRefused: string[] };
};

const dnaKeys = ["schemaVersion", "reference", "macrostructure", "typePairing", "colourAnchor", "evidence", "boundary"] as const;
const referenceKeys = ["source", "kind", "ownership"] as const;
const attributeKeys = ["name", "displayVoice", "bodyVoice", "paperBand", "displayStyle", "accentHue", "evidence"] as const;
const evidenceKeys = ["observed", "inferred", "assumed", "unknown"] as const;
const boundaryKeys = ["attributesExtracted", "protectedExpressionRefused"] as const;
const ownershipClasses: ReferenceDnaOwnership[] = ["user-owned", "product-local", "competitor-inspiration", "unknown"];
const referenceKinds = ["screenshot", "mock", "figma-brief", "design-spec"] as const;
const attributeSections: Array<[string, string[]]> = [
  ["macrostructure", ["name", "evidence"]],
  ["typePairing", ["displayVoice", "bodyVoice", "evidence"]],
  ["colourAnchor", ["paperBand", "displayStyle", "accentHue", "evidence"]],
];
const pixelClonePatterns = [
  /#[0-9a-fA-F]{3,8}\b/, /\boklch\(/i, /\brgb(?:a)?\(/i, /\bhsl(?:a)?\(/i, /\bhwb\(/i,
  /data:image\/(?:png|jpe?g|webp|gif|svg\+xml);base64,/i,
];

const finding = (code: string, severity: VerificationFinding["severity"], message: string, remediation: string, evidence: string[] = []) =>
  makeFinding("frontend.dna-validator", code, severity, "hard", message, remediation, evidence);

export const containsPixelClone = (value: string): boolean => pixelClonePatterns.some((p) => p.test(value));

export const isHighRiskReferenceOwnership = (ownership: ReferenceDnaOwnership): boolean =>
  ownership === "competitor-inspiration" || ownership === "unknown";

export const validateReferenceDna = (value: unknown): VerificationFinding[] => {
  if (!isRecord(value) || value.schemaVersion !== "1.0") {
    return [finding("dna-schema-version", "critical", "DNA artifact schemaVersion must be 1.0.", "Regenerate the artifact with schemaVersion 1.0.")];
  }
  const findings: VerificationFinding[] = [];
  if (!hasOnlyKeys(value, dnaKeys)) {
    findings.push(finding("dna-structure-contract", "critical", "DNA artifact must contain only the canonical reference, macrostructure, typePairing, colourAnchor, evidence, and boundary objects.", "Regenerate the artifact from the canonical reference-dna schema."));
  }
  const reference = isRecord(value.reference) ? value.reference : undefined;
  if (!reference || !hasOnlyKeys(reference, referenceKeys) || !nonEmpty(reference.source)
    || !referenceKinds.includes(reference.kind as never) || !ownershipClasses.includes(reference.ownership as never)) {
    findings.push(finding("dna-reference-contract", "critical", "DNA artifact reference must declare a non-empty source, a supported kind, and a classified ownership.", "Record the reference source, kind (screenshot, mock, figma-brief, design-spec), and ownership class (user-owned, product-local, competitor-inspiration, unknown)."));
  }
  const attributeValues: string[] = [];
  for (const [section, required] of attributeSections) {
    const rec = isRecord(value[section]) ? value[section] : undefined;
    if (!rec || !hasOnlyKeys(rec, attributeKeys) || !required.every((k) => nonEmpty(rec[k]))) {
      findings.push(finding("dna-attribute-contract", "critical", `DNA artifact ${section} must declare ${required.join(", ")} as non-empty strings.`, 'Record the extracted attribute for each required field; use "unknown" only with an explicit evidence note.'));
    }
    if (rec) attributeValues.push(...Object.values(rec).filter((v): v is string => typeof v === "string"));
  }
  const ev = value.evidence;
  if (!isRecord(ev) || !hasOnlyKeys(ev, evidenceKeys) || !evidenceKeys.every((k) => Array.isArray(ev[k]))) {
    findings.push(finding("dna-evidence-ledger", "critical", "DNA artifact evidence must be separated into observed, inferred, assumed, and unknown arrays.", "Record every DNA claim in exactly one evidence category; move each entry between categories instead of duplicating."));
  } else {
    for (const key of evidenceKeys) {
      for (const [index, entry] of (ev[key] as unknown[]).entries()) {
        if (!isRecord(entry) || !hasOnlyKeys(entry, ["statement", "source"]) || !nonEmpty(entry.statement)
          || (entry.source !== undefined && typeof entry.source !== "string")) {
          findings.push(finding("dna-evidence-entry-contract", "critical", `DNA evidence entry evidence.${key}[${index}] must carry a non-empty statement and an optional string source.`, "Regenerate the evidence entry against the reference-dna schema."));
        }
      }
    }
  }
  const boundary = isRecord(value.boundary) ? value.boundary : undefined;
  const extracted = Array.isArray(boundary?.attributesExtracted) ? boundary.attributesExtracted : undefined;
  const refused = Array.isArray(boundary?.protectedExpressionRefused) ? boundary.protectedExpressionRefused : undefined;
  if (!boundary || !hasOnlyKeys(boundary, boundaryKeys) || !extracted || extracted.length === 0 || !isStringArray(extracted, true) || !refused || !isStringArray(refused, true)) {
    findings.push(finding("dna-boundary-contract", "critical", "DNA artifact boundary must declare non-empty attributesExtracted and an array of protectedExpressionRefused entries.", "Record the attributes you extracted and the protected expression you refused to copy."));
  }
  if ((reference?.ownership === "competitor-inspiration" || reference?.ownership === "unknown") && refused !== undefined && refused.length === 0) {
    findings.push(finding("dna-trade-dress-refusal", "high", "A competitor or unknown-source DNA artifact must record at least one protected expression it refused (logo, exact palette-plus-layout, mascot, hero composition, trade-dress impression).", "Name the protected expression you intentionally did not extract before using the artifact in a build."));
  }
  const cloned = attributeValues.filter(containsPixelClone);
  if (cloned.length > 0) {
    findings.push(finding("dna-pixel-clone-refused", "critical", "DNA artifact attributes must be named attributes, not exact reference tokens: exact color literals and embedded pixel data are refused.", "Replace exact color literals (hex, oklch(), rgb(), hsl(), hwb()) and base64 image data with named attributes such as hue families and paper bands.", cloned));
  }
  return findings;
};

export const asReferenceDnaArtifact = (value: unknown): ReferenceDnaArtifact | undefined =>
  isRecord(value) && value.schemaVersion === "1.0" && validateReferenceDna(value).length === 0 ? (value as ReferenceDnaArtifact) : undefined;

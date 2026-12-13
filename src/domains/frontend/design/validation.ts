import { statSync } from "node:fs";
import { createVerificationReport } from "../../../runtime/verification.ts";
import type { VerificationFinding } from "../../../runtime/types.ts";
import type { BrowserObservation, DesignBrief, DesignDirection, DesignValidationResult } from "./types.ts";
import { frontendRecipeIds } from "./catalog.ts";
import { loadDesignRuleLibrarySync } from "./library.ts";
import { designRuleFamilies } from "./library-types.ts";
import { themeAxisKeys } from "./identity-fingerprint.ts";
import { validateReferenceDna } from "./dna-extraction.ts";
import { isValidBrowserObservation, interpretBrowserObservation } from "./ui-evidence.ts";
import { hasHardFailure, hasOnlyKeys, isRecord, isStringArray, isStringRecord, makeFinding, nonEmpty } from "./validate-utils.ts";

const usageFrequencies = new Set(["rare", "occasional", "frequent", "continuous", "unknown"]);
const supportedRecipeIds = new Set(frontendRecipeIds);
const axisValues = {
  density: new Set(["compact", "balanced", "spacious", "editorial"]),
  hierarchy: new Set(["action-first", "data-first", "narrative-first", "exception-first"]),
  composition: new Set(["structured-list", "grid", "split-pane", "timeline", "table", "editorial-grid"]),
  material: new Set(["flat", "bordered", "layered", "tactile", "document-like"]),
  motionIntensity: new Set(["none", "low", "medium", "high"]),
  expressionLevel: new Set(["restrained", "balanced", "expressive"]),
} as const;
const evidenceKeys = ["observed", "inferred", "assumed", "unknown"] as const;
const directionSchemaVersions = new Set(["1.0", "1.1"]);
const directionBaseKeys = ["schemaVersion", "recipeId", "selectedRuleIds", "thesis", "productReason", "axes", "typographyRoles", "colorRoles", "signatureMove", "rejectedDefaults", "destructiveCritique"] as const;

const defaultArtifactExists = (p: string) => { try { return statSync(p).isFile(); } catch { return false; } };
const finding = (code: string, severity: VerificationFinding["severity"], gate: VerificationFinding["gate"], message: string, remediation: string, evidence: string[] = []) =>
  makeFinding("frontend.design-validator", code, severity, gate, message, remediation, evidence);

export const validateDesignBrief = (brief: unknown): VerificationFinding[] => {
  if (!isRecord(brief) || brief.schemaVersion !== "1.0") return [finding("brief-schema-version", "critical", "hard", "Design brief schemaVersion must be 1.0.", "Regenerate the brief with schemaVersion 1.0.")];
  const findings: VerificationFinding[] = [];
  const product = isRecord(brief.product) ? brief.product : undefined;
  const surface = isRecord(brief.surface) ? brief.surface : undefined;
  const briefDir = isRecord(brief.direction) ? brief.direction : undefined;
  const evGroups = isRecord(brief.evidence) ? brief.evidence : undefined;

  if (!hasOnlyKeys(brief, ["schemaVersion", "product", "surface", "direction", "evidence"]) || !product || !surface || !briefDir || !evGroups) {
    findings.push(finding("brief-structure-contract", "critical", "hard", "Design brief must contain only the canonical product, surface, direction, and evidence objects.", "Regenerate the brief from the canonical design-brief schema."));
  }
  for (const [field, value] of [["product.domain", product?.domain], ["product.primaryUserOrActor", product?.primaryUserOrActor], ["product.primaryTask", product?.primaryTask], ["surface.type", surface?.type], ["surface.primaryAction", surface?.primaryAction], ["direction.existingDirection", briefDir?.existingDirection]] as const) {
    if (!nonEmpty(value)) findings.push(finding("brief-required-field", "critical", "hard", `${field} is required.`, `Provide ${field} or explicitly use "unknown".`));
  }
  if (!product || !hasOnlyKeys(product, ["domain", "primaryUserOrActor", "primaryTask", "contentTypes", "usageFrequency", "stakes"]) || !isStringArray(product.contentTypes) || !isStringArray(product.stakes) || typeof product.usageFrequency !== "string" || !usageFrequencies.has(product.usageFrequency)) {
    findings.push(finding("brief-product-contract", "critical", "hard", "Design brief product metadata must match the canonical contentTypes, usageFrequency, and stakes contract.", "Regenerate product metadata from the canonical design-brief schema."));
  }
  if (!surface || !hasOnlyKeys(surface, ["type", "primaryAction", "supportedViewports", "requiredStates"]) || !Array.isArray(surface.supportedViewports) || surface.supportedViewports.length < 2 || !surface.supportedViewports.every((w) => Number.isInteger(w) && Number(w) >= 320)) {
    findings.push(finding("brief-viewports", "high", "hard", "Material design work requires mobile and desktop viewports.", "Add at least one mobile width and one desktop width."));
  }
  if (!surface || !isStringArray(surface.requiredStates, true) || surface.requiredStates.length === 0) {
    findings.push(finding("brief-state-matrix", "high", "hard", "requiredStates must contain at least one non-empty state.", "Declare the UI states that the primary flow can actually enter."));
  }
  if (!briefDir || !hasOnlyKeys(briefDir, ["requestedTone", "antiGoals", "existingDirection"]) || !isStringArray(briefDir.requestedTone) || !isStringArray(briefDir.antiGoals)) {
    findings.push(finding("brief-direction-contract", "critical", "hard", "Design brief direction metadata must declare requestedTone, antiGoals, and existingDirection.", "Regenerate direction metadata from the canonical design-brief schema."));
  }
  if (!evGroups || !hasOnlyKeys(evGroups, evidenceKeys) || !evidenceKeys.every((k) => Array.isArray(evGroups[k]))) {
    findings.push(finding("brief-evidence-ledger", "critical", "hard", "Evidence must be separated into observed, inferred, assumed, and unknown.", "Create all four evidence arrays and move each statement into exactly one category."));
  } else {
    const seen = new Map<string, string>();
    for (const cat of evidenceKeys) {
      for (const e of evGroups[cat] as unknown[]) {
        if (!isRecord(e) || !hasOnlyKeys(e, ["statement", "source"]) || !nonEmpty(e.statement) || (e.source !== undefined && typeof e.source !== "string")) {
          findings.push(finding("brief-evidence-entry-contract", "critical", "hard", `Evidence in ${cat} must contain a non-empty statement and an optional string source.`, "Regenerate the evidence entry from the canonical design-brief schema."));
          continue;
        }
        const norm = e.statement.trim().toLowerCase(), existing = seen.get(norm);
        if (existing && existing !== cat) findings.push(finding("brief-mixed-evidence", "high", "hard", `The same statement appears as both ${existing} and ${cat}.`, "Keep each evidence statement in one category only.", [e.statement]));
        else seen.set(norm, cat);
      }
    }
  }
  return findings;
};

export const validateDesignDirection = (brief: unknown, direction: unknown): VerificationFinding[] => {
  if (!isRecord(direction) || typeof direction.schemaVersion !== "string" || !directionSchemaVersions.has(direction.schemaVersion)) {
    return [finding("direction-schema-version", "critical", "hard", "Design direction schemaVersion must be 1.0 or 1.1.", "Regenerate the direction with schemaVersion 1.0 or 1.1.")];
  }
  const findings: VerificationFinding[] = [], v11 = direction.schemaVersion === "1.1";
  for (const field of ["recipeId", "thesis", "productReason", "signatureMove", "destructiveCritique"] as const) {
    if (!nonEmpty(direction[field])) findings.push(finding("direction-required-field", "critical", "hard", `${field} is required.`, `Provide a product-specific ${field}.`));
  }
  if (!nonEmpty(direction.recipeId) || !supportedRecipeIds.has(direction.recipeId)) {
    findings.push(finding("direction-recipe-contract", "critical", "hard", "Design direction recipeId must reference a bundled frontend recipe.", "Select one of the recipes returned by recommendFrontendRecipe."));
  }
  if (direction.selectedRuleIds !== undefined) {
    const ids = isStringArray(direction.selectedRuleIds) ? direction.selectedRuleIds : [];
    const rules = loadDesignRuleLibrarySync().rules.filter((r) => ids.includes(r.id));
    const fams = new Set(rules.map(({ family }) => family));
    const compat = nonEmpty(direction.recipeId) && rules.every((r) => r.recipeIds.includes("*") || r.recipeIds.includes(direction.recipeId as string));
    if (ids.length !== designRuleFamilies.length || new Set(ids).size !== designRuleFamilies.length || rules.length !== designRuleFamilies.length || fams.size !== designRuleFamilies.length || designRuleFamilies.some((f) => !fams.has(f)) || !compat) {
      findings.push(finding("direction-rule-selection-contract", "critical", "hard", "Design direction rule metadata must select exactly one existing compatible rule from each design rule family.", "Select six unique compatible rules: typography, layout, responsive, color, state, and signature-move.", ids));
    }
  }
  const axes = isRecord(direction.axes) ? direction.axes : undefined;
  const axesValid = Boolean(axes && hasOnlyKeys(axes, Object.keys(axisValues)) && Object.entries(axisValues).every(([k, allowed]) => typeof axes[k] === "string" && allowed.has(axes[k] as never)));
  if (!axesValid) findings.push(finding("direction-axes-contract", "critical", "hard", "Design direction axes must contain supported density, hierarchy, composition, material, motionIntensity, and expressionLevel values.", "Regenerate the direction from the canonical design-direction schema."));
  if (v11) {
    if (!nonEmpty(direction.macrostructure)) findings.push(finding("direction-identity-contract", "critical", "hard", "A schemaVersion 1.1 design direction must declare a non-empty macrostructure.", "Name the page-level composition shape (hero placement, body, divider, button voice, image treatment) the direction commits to."));
    const themeAxes = isRecord(direction.themeAxes) ? direction.themeAxes : undefined;
    if (!themeAxes || !hasOnlyKeys(themeAxes, themeAxisKeys) || !themeAxisKeys.every((k) => nonEmpty(themeAxes[k]))) {
      findings.push(finding("direction-theme-axes-contract", "critical", "hard", "A schemaVersion 1.1 design direction must declare paper band, display style, and accent hue theme axes as non-empty strings.", "Declare exactly the three theme axes (paperBand, displayStyle, accentHue) from the craft catalog or product evidence."));
    }
  }
  if (!isStringRecord(direction.typographyRoles) || !isStringRecord(direction.colorRoles)) findings.push(finding("direction-role-contract", "critical", "hard", "Design direction typographyRoles and colorRoles must be string maps.", "Declare canonical typography and color role maps."));
  if (!isStringArray(direction.rejectedDefaults, true) || direction.rejectedDefaults.length === 0) findings.push(finding("direction-rejected-default", "critical", "hard", "At least one non-empty rejected default is required.", "Name a plausible but product-inappropriate default."));
  if (!hasOnlyKeys(direction, v11 ? [...directionBaseKeys, "macrostructure", "themeAxes"] : directionBaseKeys)) findings.push(finding("direction-structure-contract", "critical", "hard", "Design direction contains fields outside the canonical contract.", "Remove unsupported fields and regenerate the direction."));

  const briefRec = isRecord(brief) ? brief : undefined;
  const prod = briefRec && isRecord(briefRec.product) ? briefRec.product : undefined;
  const surf = briefRec && isRecord(briefRec.surface) ? briefRec.surface : undefined;
  const viewports = Array.isArray(surf?.supportedViewports) ? surf.supportedViewports.filter((w): w is number => typeof w === "number") : [];
  if (axesValid && /health|medical|finance|bank|legal|regulated|patient/i.test(`${typeof prod?.domain === "string" ? prod.domain : ""} ${(isStringArray(prod?.stakes) ? prod.stakes : []).join(" ")}`) && axes?.motionIntensity === "high") {
    findings.push(finding("constraint-regulated-motion", "critical", "hard", "High ambient motion is incompatible with a regulated or high-stakes interface.", "Reduce motion intensity and retain only state or cause-and-effect motion."));
  }
  if (axesValid && axes?.density === "compact" && axes.composition === "table" && axes.expressionLevel === "expressive") {
    findings.push(finding("constraint-dense-expression", "medium", "soft", "Expressive treatment may reduce scan efficiency in a compact table.", "Restrict expression to one signature move outside repeated data cells."));
  }
  if (axesValid && viewports.length > 0 && viewports.every((w) => w <= 480) && axes?.composition === "split-pane") {
    findings.push(finding("constraint-mobile-split-pane", "high", "hard", "A split-pane composition has no declared wide viewport.", "Use a staged drill-in flow or add a supported wide viewport."));
  }
  return findings;
};

const legacyBrowserChecks: Record<string, [string, VerificationFinding["severity"], string, string]> = {
  "horizontal-overflow": ["horizontal-overflow", "critical", "Page-level horizontal overflow.", "Remove the overflowing layout condition without hiding reachable content."],
  "clipped-content": ["clipped-controls", "critical", "Controls are clipped.", "Recompose or resize the affected controls without hiding required actions."],
  "sticky-overlap": ["sticky-overlap", "critical", "Sticky UI overlaps content or controls.", "Reserve layout space or adjust sticky bounds and offsets."],
  "console-error": ["runtime-console-error", "critical", "Runtime console errors remain.", "Resolve the underlying runtime errors and rerun verification."],
  "unreachable-action": ["unreachable-actions", "critical", "Required actions are unreachable.", "Move the action into the reachable flow for the affected viewport."],
  "keyboard-trap": ["keyboard-trap", "critical", "A keyboard trap was observed.", "Restore complete keyboard navigation and an escape path."],
  "invisible-focus": ["invisible-focus", "critical", "Focus is invisible in the primary flow.", "Add a visible non-clipped focus indicator."],
  "critical-axe": ["critical-axe", "critical", "Critical axe violations remain.", "Resolve the reported critical accessibility violations before verification."],
  "reduced-motion": ["reduced-motion-unverified", "high", "Reduced-motion behavior was not verified.", "Enable reduced motion and verify that essential state changes remain understandable."],
};

export const validateBrowserObservations = (brief: unknown, observations: unknown[], options: { artifactExists?: (filePath: string) => boolean } = {}): VerificationFinding[] => {
  if (observations.length === 0) return [finding("browser-evidence-missing", "high", "hard", "No browser observations were supplied.", "Render the primary route at the required viewports and states, then record observations.")];
  const findings: VerificationFinding[] = [], artifactExists = options.artifactExists ?? defaultArtifactExists;
  const surf = isRecord(brief) && isRecord(brief.surface) ? brief.surface : undefined;
  const viewports = Array.isArray(surf?.supportedViewports) ? surf.supportedViewports.filter((w): w is number => typeof w === "number") : [];
  const requiredStates = isStringArray(surf?.requiredStates) ? surf.requiredStates : [];
  const valid: BrowserObservation[] = [];
  for (const obs of observations) {
    if (!isValidBrowserObservation(obs)) findings.push(finding("browser-observation-contract", "critical", "hard", "Browser observations must match the canonical viewport, state, runtime, accessibility, and motion contract.", "Regenerate browser observations through the supported adapter contract."));
    else valid.push(obs);
  }
  const matrix = new Set(valid.map((o) => `${o.viewport.width}::${o.state}`));
  for (const vp of viewports) for (const state of requiredStates) {
    if (!matrix.has(`${vp}::${state}`)) findings.push(finding("responsive-state-evidence-missing", "high", "hard", `No browser evidence exists for ${vp}px in the ${state} state.`, "Render and inspect the state at this viewport. If the state is intentionally viewport-specific, remove it from surface.requiredStates instead of fabricating evidence for unsupported viewports."));
  }
  for (const obs of valid) {
    const label = `${obs.route} ${obs.viewport.width}x${obs.viewport.height} ${obs.state}`;
    for (const check of interpretBrowserObservation(obs).browserChecks) {
      const legacy = Object.hasOwn(legacyBrowserChecks, check.code) ? legacyBrowserChecks[check.code] : undefined;
      if (legacy) findings.push(finding(legacy[0], legacy[1], "hard", `${legacy[2]} ${label}`, legacy[3], check.locator === "document" ? [label] : [check.locator]));
    }
    if (!nonEmpty(obs.screenshotPath) || !artifactExists(obs.screenshotPath)) findings.push(finding("screenshot-evidence-missing", "high", "hard", `Screenshot evidence is missing for ${label}.`, "Capture the expected screenshot artifact and rerun browser verification.", [label]));
  }
  return findings;
};

export const validateDesignResult = (input: {
  workflowId: string; brief: DesignBrief; direction: DesignDirection; observations?: BrowserObservation[];
  capabilities?: string[]; iteration?: number; artifactExists?: (filePath: string) => boolean; referenceDna?: unknown;
}): DesignValidationResult => {
  const caps = new Set(input.capabilities ?? []), browserReady = caps.has("browser") && caps.has("screenshots");
  const artifactExists = input.artifactExists ?? defaultArtifactExists, observations = input.observations ?? [];
  const capFindings = browserReady ? [] : [
    finding("browser-capability-undeclared", "high", "soft", "Browser and screenshot capability was not declared, so no browser gate ran: responsiveness, required states, and accessibility are unchecked.", "Declare capabilities browser and screenshots, then supply observations captured with capture_ui_evidence."),
    ...(observations.length > 0 ? [finding("browser-observations-discarded", "high", "soft", `${observations.length} browser observation(s) were supplied but ignored because browser and screenshot capability was not declared.`, "Declare capabilities browser and screenshots so the supplied observations are validated instead of discarded.")] : []),
  ];
  const findings = [
    ...validateDesignBrief(input.brief), ...validateDesignDirection(input.brief, input.direction), ...capFindings,
    ...(browserReady ? validateBrowserObservations(input.brief, observations, { artifactExists }) : []),
    ...(input.referenceDna === undefined ? [] : validateReferenceDna(input.referenceDna)),
  ];
  const report = createVerificationReport({
    domain: "frontend", workflowId: input.workflowId, iteration: input.iteration,
    capabilityStatus: browserReady ? "ready" : "degraded", executionStatus: "implemented",
    verificationStatus: browserReady ? (hasHardFailure(findings) ? "failed" : "passed") : "not-run",
    findings,
    evidence: (browserReady ? observations.filter(isValidBrowserObservation) : []).flatMap((o) =>
      o.screenshotPath && artifactExists(o.screenshotPath) ? [{ kind: "screenshot", path: o.screenshotPath, description: `${o.route} at ${o.viewport.width}px in ${o.state}` }] : []),
    residualRisks: browserReady ? [] : ["Browser and screenshot evidence were not available."],
  });
  return { findings: report.findings, report };
};

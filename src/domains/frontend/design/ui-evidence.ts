import { evaluateBrowserPayload, type BrowserCheckPayload } from "./browser-checks.ts";
import { isValidStateSynchronization, type MechanicalSnapshot, type StateSynchronization, type UiEvidenceLevel, type UiCaptureEntry, type UiCheckResult, type UiEvidenceBundle } from "./evidence-types.ts";
import { defaultMechanicalCheckPolicy, evaluateMechanicalSnapshot, sortUiCheckResults, type MechanicalCheckPolicy } from "./mechanical.ts";
import type { BrowserObservation } from "./types.ts";
import { hasOnlyKeys, isFiniteNumber, isNonNegInt, isNonNegNumber, isRecord, isStringArray, nonEmpty } from "./validate-utils.ts";

export { isRecord };

export type LegacyBrowserObservation = Pick<BrowserCheckPayload,
  | "horizontalOverflow" | "clippedControls" | "unreachableActions" | "stickyOverlaps"
  | "consoleErrors" | "keyboardTraps" | "invisibleFocus" | "criticalAxeViolations" | "reducedMotionVerified"
>;
export type FrontendUiEvidenceFacts = { viewport: { width: number; height: number }; route?: string; state: string; screenshotPath: string; browser: BrowserCheckPayload; mechanicalSnapshot?: MechanicalSnapshot };
export type FrontendUiEvidenceInterpretation = { browserChecks: UiCheckResult[]; mechanicalChecks: UiCheckResult[]; checks: UiCheckResult[]; stateTransition: "certifying" | "non-certifying" };
export type PersistedUiEvidenceInterpretation = { facts: FrontendUiEvidenceFacts; interpretation: FrontendUiEvidenceInterpretation };

const browserArrayKeys = ["clippedControls", "unreachableActions", "stickyOverlaps", "consoleErrors", "keyboardTraps", "invisibleFocus", "criticalAxeViolations"] as const;

const stringArray = (p: Record<string, unknown>, field: string): string[] => {
  if (!isStringArray(p[field])) throw new Error(`Browser observation ${field} must be an array of strings.`);
  return p[field];
};
const booleanField = (p: Record<string, unknown>, field: string) => {
  if (typeof p[field] !== "boolean") throw new Error(`Browser observation ${field} must be boolean.`);
  return p[field] as boolean;
};

export const parseLegacyBrowserObservation = (value: Record<string, unknown>): LegacyBrowserObservation => ({
  horizontalOverflow: booleanField(value, "horizontalOverflow"),
  reducedMotionVerified: booleanField(value, "reducedMotionVerified"),
  ...(Object.fromEntries(browserArrayKeys.map((k) => [k, stringArray(value, k)])) as Pick<LegacyBrowserObservation, (typeof browserArrayKeys)[number]>),
});

export const isValidBrowserObservation = (value: unknown): value is BrowserObservation =>
  isRecord(value) && value.schemaVersion === "1.0" && isRecord(value.viewport)
  && Number.isInteger(value.viewport.width) && (value.viewport.width as number) > 0
  && Number.isInteger(value.viewport.height) && (value.viewport.height as number) > 0
  && nonEmpty(value.route) && nonEmpty(value.state)
  && typeof value.horizontalOverflow === "boolean" && typeof value.reducedMotionVerified === "boolean"
  && (value.screenshotPath === undefined || nonEmpty(value.screenshotPath))
  && browserArrayKeys.every((key) => isStringArray(value[key]));

const mechanicalSpecs: Array<[string, readonly string[], (e: Record<string, unknown>) => boolean, boolean?]> = [
  ["spacingContexts", ["id", "locators", "valuesPx"], (e) => nonEmpty(e.id) && isStringArray(e.locators, true) && Array.isArray(e.valuesPx) && e.valuesPx.every(isNonNegNumber)],
  ["colors", ["locator", "value", "role", "occurrences"], (e) => nonEmpty(e.locator) && nonEmpty(e.value) && (e.role === undefined || nonEmpty(e.role)) && isNonNegInt(e.occurrences)],
  ["radii", ["locator", "valuePx", "isPillOrCircle"], (e) => nonEmpty(e.locator) && isNonNegNumber(e.valuePx) && typeof e.isPillOrCircle === "boolean"],
  ["shadows", ["locator", "value", "isNone"], (e) => nonEmpty(e.locator) && nonEmpty(e.value) && typeof e.isNone === "boolean"],
  ["cards", ["locator", "depth", "repeatedCount", "semanticRole"], (e) => nonEmpty(e.locator) && isNonNegInt(e.depth) && isNonNegInt(e.repeatedCount) && ["generic", "group", "tool", "item"].includes(e.semanticRole as string)],
  ["typography", ["locator", "role", "fontSizePx", "fontWeight"], (e) => nonEmpty(e.locator) && ["h1", "h2", "h3", "body", "meta"].includes(e.role as string) && isNonNegNumber(e.fontSizePx) && isNonNegNumber(e.fontWeight)],
  ["textBlocks", ["locator", "measureCh"], (e) => nonEmpty(e.locator) && isNonNegNumber(e.measureCh)],
  ["touchTargets", ["locator", "widthPx", "heightPx", "interactive"], (e) => nonEmpty(e.locator) && isNonNegNumber(e.widthPx) && isNonNegNumber(e.heightPx) && typeof e.interactive === "boolean"],
  ["motion", ["locator", "transitionProperty", "transitionTimingFunction"], (e) => nonEmpty(e.locator) && nonEmpty(e.transitionProperty) && nonEmpty(e.transitionTimingFunction), true],
];

const parseMechanicalSnapshot = (value: unknown): MechanicalSnapshot => {
  if (!isRecord(value)) throw new Error("Browser observation mechanicalSnapshot must be an object.");
  if (!hasOnlyKeys(value, mechanicalSpecs.map(([k]) => k))) throw new Error("Browser observation mechanicalSnapshot contains unknown fields.");
  for (const [field, keys, valid, optional] of mechanicalSpecs) {
    if (optional && value[field] === undefined) continue;
    const arr = value[field];
    if (!Array.isArray(arr)) throw new Error(`Browser observation mechanicalSnapshot.${field} must be an array.`);
    const bad = arr.findIndex((e) => !isRecord(e) || !hasOnlyKeys(e, keys) || !valid(e));
    if (bad !== -1) throw new Error(`Browser observation mechanicalSnapshot.${field}[${bad}] has an invalid shape.`);
  }
  return { ...value, motion: value.motion ?? [] } as MechanicalSnapshot;
};

export const normalizeStateSynchronization = (value: unknown): StateSynchronization => {
  if (!isValidStateSynchronization(value)) {
    throw new Error("Browser observation stateSynchronization must be { status: verified | mismatch | not-applicable, path: non-empty string, observations: array of non-empty strings, optional action and changes, and a concrete reason when status is not-applicable }.");
  }
  return {
    status: value.status, path: value.path, observations: [...value.observations],
    ...(value.action !== undefined ? { action: value.action } : {}),
    ...(value.changes !== undefined ? { changes: value.changes.map(({ locator, before, after }) => ({ locator, before, after })) } : {}),
    ...(value.reason !== undefined ? { reason: value.reason } : {}),
  };
};

export const parseUiEvidencePayload = (value: unknown, options: { requireMechanical?: boolean } = {}): { browser: BrowserCheckPayload; mechanical?: MechanicalSnapshot } => {
  if (!isRecord(value)) throw new Error("Browser adapter must return one JSON object per invocation.");
  const contrast = value.contrastViolations;
  if (!Array.isArray(contrast) || !contrast.every((e) => isRecord(e) && hasOnlyKeys(e, ["locator", "ratio", "largeText"]) && nonEmpty(e.locator) && isNonNegNumber(e.ratio) && typeof e.largeText === "boolean")) {
    throw new Error("Browser observation contrastViolations must contain locator, ratio, and largeText values.");
  }
  const browser: BrowserCheckPayload = {
    ...parseLegacyBrowserObservation(value),
    stateRendered: booleanField(value, "stateRendered"),
    overlaps: stringArray(value, "overlaps"),
    focusOrderViolations: stringArray(value, "focusOrderViolations"),
    contrastViolations: contrast.map((e) => ({ locator: (e as Record<string, unknown>).locator as string, ratio: (e as Record<string, unknown>).ratio as number, largeText: (e as Record<string, unknown>).largeText as boolean })),
    stateSynchronization: normalizeStateSynchronization(value.stateSynchronization),
  };
  const mechanical = value.mechanicalSnapshot === undefined ? undefined : parseMechanicalSnapshot(value.mechanicalSnapshot);
  if (options.requireMechanical && mechanical === undefined) throw new Error("Browser observation mechanicalSnapshot must be an object.");
  return { browser, mechanical };
};

const strictRequiredKeys = ["viewport", "state", "screenshotPath", "horizontalOverflow", ...browserArrayKeys, "reducedMotionVerified", "stateRendered", "action", "changes"] as const;
const strictAllowedKeys = [...strictRequiredKeys, "route", "overlaps", "focusOrderViolations", "contrastViolations", "stateSynchronization", "mechanicalSnapshot"] as const;

export const parseStrictUiEvidenceObservation = (value: unknown, index: number, options: { requireMechanical?: boolean } = {}): FrontendUiEvidenceFacts => {
  if (!isRecord(value) || !hasOnlyKeys(value, strictAllowedKeys) || !strictRequiredKeys.every((k) => Object.hasOwn(value, k))) {
    throw new Error(`Browser observation ${index} must have the required closed shape.`);
  }
  const vp = value.viewport;
  if (!isRecord(vp) || !hasOnlyKeys(vp, ["width", "height"]) || !isFiniteNumber(vp.width) || vp.width <= 0 || !isFiniteNumber(vp.height) || vp.height <= 0) {
    throw new Error(`Browser observation ${index} viewport dimensions must be finite positive numbers.`);
  }
  if (!nonEmpty(value.state)) throw new Error(`Browser observation ${index} state must be a non-empty string.`);
  if (!nonEmpty(value.screenshotPath)) throw new Error(`Browser observation ${index} screenshotPath must be a non-empty string.`);
  if (value.route !== undefined && !nonEmpty(value.route)) throw new Error(`Browser observation ${index} route must be a non-empty string when provided.`);
  if (value.stateRendered !== true) throw new Error(`Browser observation ${index} must record stateRendered: true for the requested state.`);
  if (!nonEmpty(value.action)) throw new Error(`Browser observation ${index} must record a concrete performed action.`);
  const rawChanges = value.changes;
  if (!Array.isArray(rawChanges) || !rawChanges.every((c) => isRecord(c) && Object.keys(c).length === 3 && Object.hasOwn(c, "locator") && Object.hasOwn(c, "before") && Object.hasOwn(c, "after") && nonEmpty(c.locator) && typeof c.before === "string" && typeof c.after === "string")) {
    throw new Error(`Browser observation ${index} changes must contain closed locator, before, and after records.`);
  }
  const changes = rawChanges as Array<{ locator: string; before: string; after: string }>;
  if (!changes.some(({ before, after }) => before !== after)) throw new Error(`Browser observation ${index} must record at least one observed change where before differs from after.`);
  const parsed = parseUiEvidencePayload({
    ...value,
    overlaps: value.overlaps ?? [], focusOrderViolations: value.focusOrderViolations ?? [], contrastViolations: value.contrastViolations ?? [],
    stateSynchronization: value.stateSynchronization ?? { status: "verified", path: `${value.state} primary action`, observations: [`action=${value.action}`, ...changes.map(({ locator, before, after }) => `${locator}:${before}->${after}`)], action: value.action, changes },
  }, { requireMechanical: options.requireMechanical });
  return { viewport: { width: vp.width, height: vp.height }, route: typeof value.route === "string" ? value.route : undefined, state: value.state, screenshotPath: value.screenshotPath, browser: parsed.browser, mechanicalSnapshot: parsed.mechanical };
};

export const projectBrowserObservation = (
  payload: BrowserCheckPayload,
  input: { viewport: { width: number; height: number }; state: string; screenshotPath: string },
  route: string,
): BrowserObservation => ({
  schemaVersion: "1.0", viewport: input.viewport, route, state: input.state, screenshotPath: input.screenshotPath,
  horizontalOverflow: payload.horizontalOverflow, reducedMotionVerified: payload.reducedMotionVerified,
  ...(Object.fromEntries(browserArrayKeys.map((k) => [k, payload[k]])) as Pick<BrowserObservation, (typeof browserArrayKeys)[number]>),
});

const transitionIsCertifying = (p: BrowserCheckPayload) =>
  p.stateRendered && p.stateSynchronization.status === "verified" && Boolean(p.stateSynchronization.action?.trim()) && Boolean(p.stateSynchronization.changes?.some(({ before, after }) => before !== after));

export const interpretFrontendUiEvidence = (input: { facts: FrontendUiEvidenceFacts; evidenceLevel?: UiEvidenceLevel; mechanicalCheckPolicy?: MechanicalCheckPolicy }): FrontendUiEvidenceInterpretation => {
  const { facts } = input;
  const browserChecks = evaluateBrowserPayload({ payload: facts.browser, viewport: facts.viewport.width, state: facts.state, screenshotPath: facts.screenshotPath, includeStateTransition: input.evidenceLevel !== "observation" });
  const mechanicalChecks = facts.mechanicalSnapshot ? evaluateMechanicalSnapshot({ snapshot: facts.mechanicalSnapshot, policy: input.mechanicalCheckPolicy ?? defaultMechanicalCheckPolicy, viewport: facts.viewport.width, state: facts.state, screenshotPath: facts.screenshotPath }) : [];
  return { browserChecks, mechanicalChecks, checks: sortUiCheckResults([...browserChecks, ...mechanicalChecks]), stateTransition: transitionIsCertifying(facts.browser) ? "certifying" : "non-certifying" };
};

export const interpretBrowserObservation = (observation: BrowserObservation): FrontendUiEvidenceInterpretation =>
  interpretFrontendUiEvidence({
    evidenceLevel: "observation",
    facts: {
      viewport: observation.viewport, route: observation.route, state: observation.state, screenshotPath: observation.screenshotPath ?? "",
      browser: {
        ...parseLegacyBrowserObservation(observation as unknown as Record<string, unknown>),
        stateRendered: true, overlaps: [], focusOrderViolations: [], contrastViolations: [],
        stateSynchronization: { status: "not-applicable", path: "compatibility observation", observations: ["Observation-level capture does not include State-transition evidence."], reason: "State-transition evidence is available only at the verifiable UI-evidence level." },
      },
    },
  });

export const interpretUiEvidenceCapture = (input: { capture: UiCaptureEntry; route: string; requireMechanical?: boolean; mechanicalCheckPolicy?: MechanicalCheckPolicy }): PersistedUiEvidenceInterpretation => {
  const { capture } = input;
  if (capture.observation.viewport.width !== capture.viewport.width || capture.observation.viewport.height !== capture.viewport.height
    || capture.observation.route !== input.route || capture.observation.state !== capture.state || capture.observation.screenshotPath !== capture.screenshotPath) {
    throw new Error("capture observation identity does not match its requested route, viewport, state, or screenshot");
  }
  if (typeof capture.stateRendered !== "boolean") throw new Error("capture rendered-state evidence is missing or malformed");
  const parsed = parseUiEvidencePayload({
    ...capture.observation, stateRendered: capture.stateRendered, overlaps: capture.overlaps ?? [],
    focusOrderViolations: capture.focusOrderViolations ?? [], contrastViolations: capture.contrastViolations ?? [],
    stateSynchronization: capture.stateSynchronization, mechanicalSnapshot: capture.mechanicalSnapshot,
  }, { requireMechanical: input.requireMechanical });
  const facts: FrontendUiEvidenceFacts = { viewport: capture.viewport, route: input.route, state: capture.state, screenshotPath: capture.screenshotPath, browser: parsed.browser, mechanicalSnapshot: parsed.mechanical };
  return { facts, interpretation: interpretFrontendUiEvidence({ facts, mechanicalCheckPolicy: input.mechanicalCheckPolicy }) };
};

export const interpretUiEvidenceBundle = (input: { bundle: UiEvidenceBundle; requireMechanical?: boolean; mechanicalCheckPolicy?: MechanicalCheckPolicy }) => {
  const captures: Array<PersistedUiEvidenceInterpretation & { capture: UiCaptureEntry }> = [], issues: string[] = [];
  for (const [index, capture] of input.bundle.captures.entries()) {
    try { captures.push({ capture, ...interpretUiEvidenceCapture({ capture, route: input.bundle.route, requireMechanical: input.requireMechanical, mechanicalCheckPolicy: input.mechanicalCheckPolicy }) }); }
    catch (error) { issues.push(`capture ${index}: ${error instanceof Error ? error.message : String(error)}`); }
  }
  return { captures, issues };
};

export const createUiEvidenceCapture = (input: {
  entry: { viewport: { width: number; height: number }; state: string; screenshotPath: string };
  route: string; browser: BrowserCheckPayload; mechanicalSnapshot: MechanicalSnapshot; mechanicalCheckPolicy?: MechanicalCheckPolicy;
}): UiCaptureEntry => {
  const facts: FrontendUiEvidenceFacts = { viewport: input.entry.viewport, route: input.route, state: input.entry.state, screenshotPath: input.entry.screenshotPath, browser: input.browser, mechanicalSnapshot: input.mechanicalSnapshot };
  return {
    ...input.entry,
    observation: projectBrowserObservation(input.browser, input.entry, input.route),
    stateRendered: input.browser.stateRendered,
    stateSynchronization: normalizeStateSynchronization(input.browser.stateSynchronization),
    overlaps: [...input.browser.overlaps],
    focusOrderViolations: [...input.browser.focusOrderViolations],
    contrastViolations: input.browser.contrastViolations.map(({ locator, ratio, largeText }) => ({ locator, ratio, largeText })),
    mechanicalSnapshot: input.mechanicalSnapshot,
    checks: interpretFrontendUiEvidence({ facts, mechanicalCheckPolicy: input.mechanicalCheckPolicy }).checks,
  };
};

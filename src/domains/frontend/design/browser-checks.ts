import type { StateSynchronization, UiCheckCode, UiCheckResult } from "./evidence-types.ts";
import { defaultMechanicalCheckPolicy, sortUiCheckResults } from "./mechanical.ts";

export type BrowserCheckPayload = {
  horizontalOverflow: boolean;
  clippedControls: string[];
  unreachableActions: string[];
  stickyOverlaps: string[];
  consoleErrors: string[];
  keyboardTraps: string[];
  invisibleFocus: string[];
  criticalAxeViolations: string[];
  reducedMotionVerified: boolean;
  stateRendered: boolean;
  overlaps: string[];
  focusOrderViolations: string[];
  contrastViolations: Array<{ locator: string; ratio: number; largeText: boolean }>;
  stateSynchronization: StateSynchronization;
};

export const uiStateCheckCodes = new Set<UiCheckCode>([
  "ui-state-not-rendered", "ui-state-action-missing", "ui-state-change-missing",
  "ui-state-desynchronized", "state-not-rendered", "state-mismatch",
]);

const makeCheck = (
  viewport: number, state: string, screenshotPath: string,
  code: UiCheckCode, severity: UiCheckResult["severity"], locator: string,
  expected: string, remediation: string, measured?: string,
): UiCheckResult => ({
  code, severity, gate: "hard", viewport, state, locator,
  ...(measured === undefined ? {} : { measured }),
  expected, evidence: [screenshotPath, locator], remediation,
});

export const evaluateUiStatePayload = (input: {
  stateRendered: boolean;
  stateSynchronization: StateSynchronization;
  viewport: number;
  state: string;
  screenshotPath: string;
}): UiCheckResult[] => {
  const { stateRendered, stateSynchronization: sync, viewport, state, screenshotPath } = input;
  const checks: UiCheckResult[] = [];
  const push = (code: UiCheckCode, locator: string, measured: string | undefined, expected: string, remediation: string) =>
    checks.push(makeCheck(viewport, state, screenshotPath, code, "high", locator, expected, remediation, measured));
  if (!stateRendered) push("ui-state-not-rendered", "document", `${state} state absent`, `the ${state} state is rendered`, "Exercise and render the requested state before capture.");
  if (sync.status === "verified") {
    if (!sync.action?.trim()) push("ui-state-action-missing", sync.path, "no performed action recorded", "a concrete state-changing action is performed and recorded", "Perform the primary action and record the concrete interaction before claiming verified synchronization.");
    if (!sync.changes?.some(({ before, after }) => before !== after)) push("ui-state-change-missing", sync.path, "no observed before/after value changed", "at least one observed locator changes value after the recorded action", "Record locator-level values before and after the action, including at least one actual change.");
  } else if (sync.status === "not-applicable") {
    push("ui-state-action-missing", sync.path, sync.reason, "a concrete state-changing action with observable before/after evidence", "Capture an applicable interactive state and perform its primary action before requesting a verified outcome.");
  } else if (sync.status === "mismatch") {
    push("ui-state-desynchronized", sync.path, sync.observations.join("; "), "the primary action updates every dependent representation consistently", "Repair the causal state path and recapture observed values after performing the primary action.");
  }
  return sortUiCheckResults(checks);
};

export const evaluateBrowserPayload = (input: {
  payload: BrowserCheckPayload;
  viewport: number;
  state: string;
  screenshotPath: string;
  includeStateTransition?: boolean;
}): UiCheckResult[] => {
  const { payload, viewport, state, screenshotPath, includeStateTransition = true } = input;
  const checks: UiCheckResult[] = [];
  const add = (code: UiCheckCode, severity: UiCheckResult["severity"], locator: string, expected: string, remediation: string, measured?: string) =>
    checks.push(makeCheck(viewport, state, screenshotPath, code, severity, locator, expected, remediation, measured));
  const addStrings = (values: string[], code: UiCheckCode, severity: UiCheckResult["severity"], expected: string, remediation: string) =>
    values.forEach((loc) => add(code, severity, loc, expected, remediation));

  if (payload.horizontalOverflow) add("horizontal-overflow", "high", "document", "no horizontal overflow", "Find and resize or reflow the overflowing element; do not mask it with overflow-x-hidden.", "scrollWidth exceeds clientWidth");
  addStrings(payload.clippedControls, "clipped-content", "high", "controls remain fully visible", "Resize or reflow the clipped control at this viewport.");
  addStrings(payload.overlaps, "element-overlap", "high", "interactive and content regions do not overlap", "Adjust layout constraints so the elements no longer overlap.");
  addStrings(payload.stickyOverlaps, "sticky-overlap", "high", "sticky regions do not obscure content or controls", "Reserve sticky offset space and verify scroll positions.");
  addStrings(payload.consoleErrors, "console-error", "critical", "no runtime console errors", "Resolve the runtime error and recapture fresh evidence.");
  addStrings(payload.unreachableActions, "unreachable-action", "high", "every required action is reachable", "Restore a visible and keyboard-reachable path to this action.");
  addStrings(payload.keyboardTraps, "keyboard-trap", "critical", "Tab, Shift+Tab, and Escape navigation can leave the component", "Correct focus management and provide the expected escape path.");
  addStrings(payload.focusOrderViolations, "focus-order", "high", "focus order follows the visual and semantic workflow", "Reorder DOM or focus management to match the expected task sequence.");
  addStrings(payload.invisibleFocus, "invisible-focus", "high", "every focused control has a visible indicator", "Add a visible focus treatment with sufficient contrast.");
  for (const v of payload.contrastViolations) {
    const threshold = v.largeText ? defaultMechanicalCheckPolicy.largeTextContrast : defaultMechanicalCheckPolicy.normalTextContrast;
    if (v.ratio < threshold) add("contrast", "high", v.locator, `contrast ratio at least ${threshold}:1`, "Adjust foreground or background roles until the required contrast ratio is met.", `${v.ratio}:1`);
  }
  addStrings(payload.criticalAxeViolations, "critical-axe", "critical", "no critical accessibility violations", "Resolve the critical accessibility violation and rerun the adapter checks.");
  if (!payload.reducedMotionVerified) add("reduced-motion", "high", "document", "motion is removed or reduced under reduced-motion emulation", "Implement and verify the reduced-motion behavior.", "prefers-reduced-motion not verified");
  if (includeStateTransition) checks.push(...evaluateUiStatePayload({ stateRendered: payload.stateRendered, stateSynchronization: payload.stateSynchronization, viewport, state, screenshotPath }));
  return sortUiCheckResults(checks);
};

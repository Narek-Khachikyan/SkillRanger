import type { MechanicalSnapshot, UiCheckResult } from "./evidence-types.ts";

export type MechanicalCheckPolicy = {
  spacingScalePx: readonly number[];
  maxSpacingValuesPerContext: number;
  maxRolelessColorOccurrences: number;
  maxRadiusValues: number;
  maxShadowValues: number;
  maxTextMeasureCh: number;
  minTouchTargetPx: number;
  minHeadingScaleRatio: number;
  normalTextContrast: number;
  largeTextContrast: number;
  maxTransitionPropertiesPerElement: number;
};

export const defaultMechanicalCheckPolicy = {
  spacingScalePx: [0, 2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96],
  maxSpacingValuesPerContext: 2,
  maxRolelessColorOccurrences: 0,
  maxRadiusValues: 3,
  maxShadowValues: 3,
  maxTextMeasureCh: 75,
  minTouchTargetPx: 44,
  minHeadingScaleRatio: 1.2,
  normalTextContrast: 4.5,
  largeTextContrast: 3,
  maxTransitionPropertiesPerElement: 16,
} as const satisfies MechanicalCheckPolicy;

const severityRank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
export const sortUiCheckResults = (checks: UiCheckResult[]) => checks.sort((a, b) =>
  severityRank[a.severity] - severityRank[b.severity] || a.code.localeCompare(b.code) || a.locator.localeCompare(b.locator));

const cubicBezierPattern = /cubic-bezier\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/g;
const hasOvershootTiming = (tf: string) =>
  [...tf.matchAll(cubicBezierPattern)].some((m) => Number(m[2]) < 0 || Number(m[2]) > 1 || Number(m[4]) < 0 || Number(m[4]) > 1);

export const evaluateMechanicalSnapshot = (input: {
  snapshot: MechanicalSnapshot;
  policy: MechanicalCheckPolicy;
  viewport: number;
  state: string;
  screenshotPath: string;
}): UiCheckResult[] => {
  const { snapshot, policy, viewport, state, screenshotPath } = input;
  const checks: UiCheckResult[] = [];
  const push = (code: UiCheckResult["code"], locator: string, measured: string, expected: string, remediation: string, severity: UiCheckResult["severity"] = "medium", gate: UiCheckResult["gate"] = "soft") =>
    checks.push({ code, severity, gate, viewport, state, locator, measured, expected, evidence: [screenshotPath, locator], remediation });

  for (const ctx of snapshot.spacingContexts) {
    const vals = [...new Set(ctx.valuesPx)];
    if (vals.length > policy.maxSpacingValuesPerContext || vals.some((v) => !policy.spacingScalePx.includes(v))) {
      push("inconsistent-spacing", ctx.locators.join(", ") || ctx.id, vals.join(", "), `at most ${policy.maxSpacingValuesPerContext} values from the spacing scale`, "Use a consistent spacing role from the approved scale within this context.");
    }
  }
  for (const c of snapshot.colors) {
    if (!c.role && c.occurrences <= policy.maxRolelessColorOccurrences + 1) {
      push("random-color", c.locator, `${c.value} (${c.occurrences} occurrence)`, "a named color role or repeated intentional use", "Map this color to a semantic role or remove the one-off value.");
    }
  }
  const radii = snapshot.radii.filter(({ isPillOrCircle }) => !isPillOrCircle);
  const radiusVals = [...new Set(radii.map(({ valuePx }) => valuePx))];
  if (radiusVals.length > policy.maxRadiusValues) push("excessive-radii", radii.map(({ locator }) => locator).join(", "), radiusVals.join(", "), `at most ${policy.maxRadiusValues} non-pill radius values`, "Consolidate non-pill corners onto a small radius scale.");

  const shadows = snapshot.shadows.filter(({ isNone }) => !isNone);
  const shadowVals = [...new Set(shadows.map(({ value }) => value))];
  if (shadowVals.length > policy.maxShadowValues) push("excessive-shadows", shadows.map(({ locator }) => locator).join(", "), `${shadowVals.length} distinct shadows`, `at most ${policy.maxShadowValues} non-none shadow values`, "Consolidate shadows onto intentional elevation roles.");

  for (const card of snapshot.cards) {
    if (card.semanticRole === "generic" && (card.depth > 1 || card.repeatedCount >= 4)) {
      push("generic-card-repetition", card.locator, `depth ${card.depth}, repeated ${card.repeatedCount}`, "generic cards are not nested and repeat fewer than four times", "Replace repetitive generic cards with a product-specific grouping or list pattern.");
    }
  }
  const headings = (["h1", "h2", "h3"] as const).map((r) => snapshot.typography.find((e) => e.role === r)).filter((e): e is MechanicalSnapshot["typography"][number] => Boolean(e));
  for (let i = 0; i < headings.length - 1; i += 1) {
    const ratio = headings[i + 1].fontSizePx === 0 ? Number.POSITIVE_INFINITY : headings[i].fontSizePx / headings[i + 1].fontSizePx;
    if (ratio < policy.minHeadingScaleRatio) push("weak-typography-hierarchy", `${headings[i].locator}, ${headings[i + 1].locator}`, `ratio ${ratio.toFixed(2)}`, `adjacent heading size ratio at least ${policy.minHeadingScaleRatio}`, "Increase the visual distinction between adjacent heading roles.");
  }
  for (const b of snapshot.textBlocks) {
    if (b.measureCh > policy.maxTextMeasureCh) push("text-measure", b.locator, `${b.measureCh}ch`, `at most ${policy.maxTextMeasureCh}ch`, "Constrain the text block measure for readable scanning.");
  }
  for (const t of snapshot.touchTargets) {
    if (t.interactive && (t.widthPx < policy.minTouchTargetPx || t.heightPx < policy.minTouchTargetPx)) {
      push("touch-target", t.locator, `${t.widthPx}x${t.heightPx}px`, `at least ${policy.minTouchTargetPx}x${policy.minTouchTargetPx}px`, "Increase the interactive hit area without obscuring adjacent controls.", "high", "hard");
    }
  }
  for (const m of snapshot.motion) {
    const props = m.transitionProperty.split(/[\s,]+/).filter(Boolean);
    if (props.includes("all") || props.length > policy.maxTransitionPropertiesPerElement) {
      push("transition-all", m.locator, props.length > policy.maxTransitionPropertiesPerElement ? `${props.length} transitioned properties` : m.transitionProperty, `a bounded, explicitly listed transition-property set of at most ${policy.maxTransitionPropertiesPerElement} properties, without the all keyword or an engine-expanded all list`, "List the specific properties that animate instead of transitioning everything.", "medium", "hard");
    }
    if (hasOvershootTiming(m.transitionTimingFunction)) {
      push("bouncy-easing", m.locator, m.transitionTimingFunction, "a timing function whose cubic-bezier control points stay inside [0, 1]", "Replace the bouncy or overshoot easing with a timing function whose control points stay within [0, 1].", "medium", "hard");
    }
  }
  return sortUiCheckResults(checks);
};

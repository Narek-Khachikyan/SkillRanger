import {
  interpretFrontendUiEvidence,
  isRecord,
  parseStrictUiEvidenceObservation,
  type FrontendUiEvidenceFacts,
} from "./design/ui-evidence.ts";
import { hasOnlyKeys, isNonEmptyStringArray } from "./design/validate-utils.ts";
import {
  defaultDiversificationCount,
  evaluateDiversificationGate,
  parseDiversificationMessage,
  type DiversificationSnapshot,
} from "./design/identity-fingerprint.ts";
import type { DomainValidatorEvaluator, DomainValidatorProjection } from "../types.ts";
import type { EvidenceArtifact } from "../../runtime/strict/types.ts";
import { withoutVerifiedRuns, type Result } from "../../runtime/strict/core-validators.ts";
import { canonicalizeJson } from "../../runtime/skill-run/validation.ts";
import { evaluateTailwindSource, gateSlug } from "./source-validator.ts";

export const evaluatePerformanceClaims = (projection: DomainValidatorProjection) => {
  const output = isRecord(projection.output) ? projection.output : undefined;
  const findings = Array.isArray(output?.findings) ? output.findings.filter(isRecord) : [];
  const measurements = Array.isArray(output?.measurementsInspected)
    ? output.measurementsInspected.filter((i): i is string => typeof i === "string") : [];
  const gaps = Array.isArray(output?.measurementGaps)
    ? output.measurementGaps.filter((i): i is string => typeof i === "string" && i.trim().length > 0) : [];
  const beforeAfter = measurements.some((i) => /before/i.test(i)) && measurements.some((i) => /after/i.test(i));
  const checks: Record<string, boolean> = {
    "finding-dimension-present": findings.every((f) => typeof f.affectedFlow === "string" && typeof f.dimension === "string"),
    "measured-claim-has-artifact": findings.filter((f) => f.basis === "measured").every((f) => Array.isArray(f.evidence) && f.evidence.length > 0),
    "before-after-required-for-win": output?.mode !== "validate-change" || beforeAfter,
    "unmeasured-claims-labeled-risk": findings.every((f) => f.basis === "measured" || f.basis === "risk"),
    "exact-missing-measurement": !findings.some((f) => f.basis === "risk") || gaps.length > 0,
    "priority-confidence-present": findings.every((f) => typeof f.impact === "string" && typeof f.confidence === "string" && typeof f.tradeoff === "string"),
    "no-false-performance-win": output?.mode !== "validate-change" || beforeAfter,
  };
  const slug = gateSlug(projection.gateId);
  const passed = output !== undefined && checks[slug] === true;
  return { passed, ...(passed ? {} : { message: `Performance report failed ${slug}.` }) };
};

const browserGateSlugs = [
  "required-states-covered", "no-horizontal-overflow", "no-clipped-controls", "no-sticky-overlap",
  "focus-visible", "no-runtime-console-errors", "reduced-motion-verified", "bounded-motion",
];
const observationKeys = [
  "viewport", "state", "screenshotPath", "horizontalOverflow", "clippedControls", "unreachableActions",
  "stickyOverlaps", "consoleErrors", "keyboardTraps", "invisibleFocus", "criticalAxeViolations",
  "reducedMotionVerified", "stateRendered", "action", "changes",
] as const;
const certifyingHardCodes = new Set([
  "horizontal-overflow", "clipped-content", "element-overlap", "unreachable-action", "sticky-overlap",
  "focus-order", "keyboard-trap", "invisible-focus", "critical-axe", "contrast", "console-error",
  "reduced-motion", "ui-state-not-rendered", "ui-state-action-missing", "ui-state-change-missing",
  "ui-state-desynchronized", "transition-all", "bouncy-easing",
]);

const parseRequiredStates = (value: unknown): string[] => {
  if (!isNonEmptyStringArray(value)) throw new Error("verification-input requiredStates must be a non-empty array of strings.");
  return [...new Set(value)];
};

const deriveBrowserGateResults = (
  value: unknown,
  artifacts: readonly EvidenceArtifact[],
  options: { requiredStates?: readonly string[] } = {},
): Record<string, Result> => {
  const failed = (message: string) => Object.fromEntries(browserGateSlugs.map((s) => [s, { passed: false, message }]));
  if (!isRecord(value) || !hasOnlyKeys(value, ["observations", "requiredStates"]) || !Array.isArray(value.observations)) {
    return failed(
      "verification-input for frontend/browser-hard-gates must be exactly { observations: [...] }, "
      + `with optional requiredStates metadata, where every observation has the closed shape: ${observationKeys.join(", ")}. `
      + "Self-declared pass flags are not accepted; observations must include a rendered state, "
      + "a concrete action, and an observed before/after change bound to real browser capture evidence.",
    );
  }
  let observations: FrontendUiEvidenceFacts[];
  let requiredStates: string[] | undefined;
  try {
    const declared = Object.hasOwn(value, "requiredStates") ? parseRequiredStates(value.requiredStates) : undefined;
    const opted = options.requiredStates === undefined ? undefined : parseRequiredStates(options.requiredStates);
    observations = value.observations.map((o, i) => parseStrictUiEvidenceObservation(o, i, { requireMechanical: true }));
    requiredStates = opted ?? declared;
  } catch (error) {
    return failed(error instanceof Error ? error.message : "verification-input must contain valid browser observations.");
  }
  const screenshotBindings = new Set(
    artifacts
      .filter((a): a is EvidenceArtifact & { sourcePath: string } => /^browser-screenshot-\d+$/.test(a.kind) && typeof a.sourcePath === "string")
      .map(({ kind, sourcePath }) => `${kind.slice("browser-screenshot-".length)}::${sourcePath}`),
  );
  const paths = observations.map(({ screenshotPath }) => screenshotPath);
  if (new Set(paths).size !== paths.length) return failed("Browser observations must use distinct screenshot paths.");
  if (observations.some(({ viewport, screenshotPath }) => !screenshotBindings.has(`${viewport.width}::${screenshotPath}`))) {
    return failed("Observation screenshot is not bound to ingested evidence.");
  }
  const checks = observations.flatMap((facts) => interpretFrontendUiEvidence({ facts }).checks);
  const unsupported = checks.filter(({ code, gate }) => gate === "hard" && !certifyingHardCodes.has(code));
  if (unsupported.length > 0) {
    return failed(`Canonical frontend UI evidence contains non-certifying hard findings: ${unsupported.map(({ code }) => code).join(", ")}.`);
  }
  const hasCheck = (codes: string[]) => !checks.some(({ code }) => codes.includes(code));
  const widths = new Set(observations.map(({ viewport }) => viewport.width));
  const matrixStates = requiredStates ?? [...new Set(observations.map(({ state }) => state))];
  const matrixComplete = [390, 768, 1440].every((w) =>
    widths.has(w) && matrixStates.every((s) => observations.some((o) => o.viewport.width === w && o.state === s)));
  return {
    "required-states-covered": { passed: matrixComplete && hasCheck(["ui-state-not-rendered", "ui-state-action-missing", "ui-state-change-missing", "ui-state-desynchronized"]) },
    "no-horizontal-overflow": { passed: hasCheck(["horizontal-overflow"]) },
    "no-clipped-controls": { passed: hasCheck(["clipped-content", "element-overlap", "unreachable-action"]) },
    "no-sticky-overlap": { passed: hasCheck(["sticky-overlap"]) },
    "focus-visible": { passed: hasCheck(["focus-order", "keyboard-trap", "invisible-focus", "critical-axe", "contrast"]) },
    "no-runtime-console-errors": { passed: hasCheck(["console-error"]) },
    "reduced-motion-verified": { passed: hasCheck(["reduced-motion"]) },
    "bounded-motion": { passed: hasCheck(["transition-all", "bouncy-easing"]) },
  };
};

export const evaluateBrowserHardGates = (projection: DomainValidatorProjection) => {
  const slug = gateSlug(projection.gateId);
  const brief = isRecord(projection.input) && isRecord(projection.input.brief) ? projection.input.brief : undefined;
  const surface = isRecord(brief?.surface) ? brief.surface : undefined;
  const requiredStates = isNonEmptyStringArray(surface?.requiredStates) ? surface.requiredStates : undefined;
  return deriveBrowserGateResults(projection.verificationInput, projection.artifacts, { requiredStates })[slug]
    ?? { passed: false, message: `Browser hard gate ${slug} is not a certifying gate.` };
};

export const evaluateIdentityDiversification = (projection: DomainValidatorProjection): Result => {
  const slug = gateSlug(projection.gateId);
  if (slug !== "identity-diversification") return { passed: false, message: `Gate ${slug} is not the identity-diversification gate.` };
  if (isRecord(projection.direction) && typeof projection.direction.schemaVersion === "string" && projection.direction.schemaVersion !== "1.1") {
    return { passed: false, message: canonicalizeJson({ gate: "identity-diversification", passed: false, reason: "direction-schema-version", schemaVersion: projection.direction.schemaVersion }) };
  }
  let recordedSnapshot: DiversificationSnapshot | undefined;
  const recorded = (projection.verificationReports ?? []).at(-1)?.gateResults.find(({ gateId }) => gateId === projection.gateId);
  if (recorded?.message !== undefined) {
    const parsed = parseDiversificationMessage(recorded.message);
    if (!parsed) return { passed: false, message: "The recorded identity-diversification gate result is malformed." };
    recordedSnapshot = parsed.snapshot;
  }
  const count = Number.isInteger(projection.diversificationCount) && projection.diversificationCount! >= 1
    ? projection.diversificationCount! : defaultDiversificationCount;
  const result = evaluateDiversificationGate({
    direction: projection.direction,
    verifiedRuns: projection.verifiedRuns ?? [],
    count,
    ...(recordedSnapshot === undefined ? {} : { recordedSnapshot }),
  });
  return { passed: result.passed, message: result.message };
};

export const frontendValidatorEvaluators: Readonly<Record<string, DomainValidatorEvaluator>> = {
  "frontend/performance-claims": withoutVerifiedRuns(evaluatePerformanceClaims),
  "frontend/browser-hard-gates": withoutVerifiedRuns(evaluateBrowserHardGates),
  "frontend/tailwind-source": withoutVerifiedRuns(evaluateTailwindSource),
  "frontend/identity-diversification": evaluateIdentityDiversification,
};

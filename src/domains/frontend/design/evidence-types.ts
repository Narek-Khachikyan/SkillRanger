import type { BrowserObservation } from "./types.ts";
import { isRecord, isStringArray, nonEmpty } from "./validate-utils.ts";

export type UiEvidenceLevel = "observation" | "verifiable";

export type UiCheckCode =
  | "horizontal-overflow" | "clipped-content" | "element-overlap" | "sticky-overlap"
  | "console-error" | "unreachable-action" | "keyboard-trap" | "focus-order"
  | "invisible-focus" | "contrast" | "critical-axe" | "reduced-motion"
  | "ui-state-not-rendered" | "ui-state-action-missing" | "ui-state-change-missing"
  | "ui-state-desynchronized" | "state-not-rendered" | "state-mismatch"
  | "inconsistent-spacing" | "random-color" | "excessive-radii" | "excessive-shadows"
  | "generic-card-repetition" | "weak-typography-hierarchy" | "text-measure" | "touch-target"
  | "transition-all" | "bouncy-easing";

export type UiCheckResult = {
  code: UiCheckCode;
  severity: "critical" | "high" | "medium" | "low";
  gate: "hard" | "soft";
  viewport: number;
  state: string;
  locator: string;
  measured?: string;
  expected: string;
  evidence: string[];
  remediation: string;
};

export type MechanicalSnapshot = {
  spacingContexts: Array<{ id: string; locators: string[]; valuesPx: number[] }>;
  colors: Array<{ locator: string; value: string; role?: string; occurrences: number }>;
  radii: Array<{ locator: string; valuePx: number; isPillOrCircle: boolean }>;
  shadows: Array<{ locator: string; value: string; isNone: boolean }>;
  cards: Array<{ locator: string; depth: number; repeatedCount: number; semanticRole: "generic" | "group" | "tool" | "item" }>;
  typography: Array<{ locator: string; role: "h1" | "h2" | "h3" | "body" | "meta"; fontSizePx: number; fontWeight: number }>;
  textBlocks: Array<{ locator: string; measureCh: number }>;
  touchTargets: Array<{ locator: string; widthPx: number; heightPx: number; interactive: boolean }>;
  motion: Array<{ locator: string; transitionProperty: string; transitionTimingFunction: string }>;
};

export type StateSynchronization = {
  status: "verified" | "mismatch" | "not-applicable";
  path: string;
  observations: string[];
  action?: string;
  changes?: Array<{ locator: string; before: string; after: string }>;
  reason?: string;
};

const stateSynchronizationStatuses = ["verified", "mismatch", "not-applicable"];

export const isValidStateSynchronization = (value: unknown): value is StateSynchronization => {
  if (!isRecord(value)) return false;
  const { status, path, observations, action, changes, reason } = value;
  if (!stateSynchronizationStatuses.includes(status as string) || !nonEmpty(path)) return false;
  if (!isStringArray(observations, true) || observations.length < (status === "not-applicable" ? 1 : 2)) return false;
  if ((action !== undefined && typeof action !== "string") || (reason !== undefined && typeof reason !== "string")) return false;
  if (changes !== undefined && (!Array.isArray(changes) || !changes.every((c) => isRecord(c) && nonEmpty(c.locator) && typeof c.before === "string" && typeof c.after === "string"))) return false;
  return status !== "not-applicable" || nonEmpty(reason);
};

export type UiCaptureEntry = {
  viewport: { width: number; height: number };
  state: string;
  screenshotPath: string;
  observation: BrowserObservation;
  stateRendered?: boolean;
  stateSynchronization: StateSynchronization;
  overlaps?: string[];
  focusOrderViolations?: string[];
  contrastViolations?: Array<{ locator: string; ratio: number; largeText: boolean }>;
  mechanicalSnapshot?: MechanicalSnapshot;
  checks: UiCheckResult[];
};

export type UiEvidenceBundle = {
  schemaVersion: "1.0";
  evidenceLevel?: UiEvidenceLevel;
  id: string;
  variantId: string;
  iteration: number;
  sourceIdentity: string;
  route: string;
  capturedAt: string;
  requiredViewports: [390, 768, 1440];
  requiredStates: string[];
  captures: UiCaptureEntry[];
  adapterCapabilities: string[];
};

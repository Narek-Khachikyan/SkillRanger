import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { readContainedFile } from "./contained-file.ts";
import { assertValidCriticReportV2 } from "./critic.ts";
import { isRfc3339DateTime } from "./date-time.ts";
import type { CriticReportV2, EvidenceArtifact, SkillLedger, VerifiedRunDirection } from "./types.ts";

export type Result = { passed: boolean; message?: string };
export type ValidatorEvaluationContext = {
  projectRoot: string; ledger: SkillLedger; artifacts: readonly EvidenceArtifact[]; artifactBytes: Map<string, Buffer>;
  output?: unknown; verificationInput?: unknown; sourceReview?: unknown; criticReport?: CriticReportV2;
  direction?: unknown; verifiedRuns?: readonly VerifiedRunDirection[]; diversificationCount?: number; gateId?: string;
};
export type GateEvaluator<Context, Output = Result> = ((context: Context) => Output) & {
  /** Unannotated evaluators receive the full verified-run projection. */
  readonly needsVerifiedRuns?: boolean;
};
export type ValidatorEvaluator = GateEvaluator<ValidatorEvaluationContext, Result | Promise<Result>>;

export const withoutVerifiedRuns = <Context, Output>(evaluate: (context: Context) => Output) =>
  Object.assign((context: Context) => evaluate(context), { needsVerifiedRuns: false });

const digest = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const integrityFailure: Result = { passed: false, message: "Staged artifact digest, size, path, or file type changed." };
const criticIndependenceMsg = "Distinct invocation IDs provide host-attested critic/executor separation; they do not technically prove independent execution.";

export const parse = <T = unknown>(artifact: EvidenceArtifact | undefined, artifactBytes: Map<string, Buffer>): T | undefined => {
  if (!artifact) return undefined;
  try { return JSON.parse(artifactBytes.get(artifact.artifactId)?.toString("utf8") ?? "") as T; } catch { return undefined; }
};

export const canonicalCriticArtifact = (ledger: SkillLedger, artifacts: EvidenceArtifact[]) => {
  const attempts = new Set(ledger.steps.filter(({ type }) => type === "critic").flatMap((s) => {
    const a = s.attempts.at(-1)?.attempt;
    return a === undefined ? [] : [`${s.id}\u0000${a}`];
  }));
  return artifacts.filter((a) => a.validatedAs === "critic-report"
    && a.attributions.some((at) => at.relation === "produced" && at.skillId === ledger.skillId && attempts.has(`${at.stepId}\u0000${at.attempt}`))).at(-1);
};

export const coreValidatorEvaluators: Readonly<Record<string, ValidatorEvaluator>> = {
  "core/artifact-integrity": withoutVerifiedRuns(async (ctx) => {
    const canonicalRoot = await realpath(ctx.projectRoot).catch(() => undefined);
    if (!canonicalRoot) return integrityFailure;
    for (const a of ctx.artifacts) {
      try {
        const { bytes } = await readContainedFile({ projectRoot: ctx.projectRoot, canonicalRoot, target: path.resolve(ctx.projectRoot, a.path), phase: "verification" });
        if (bytes.byteLength !== a.size || digest(bytes) !== a.sha256) return integrityFailure;
        ctx.artifactBytes.set(a.artifactId, bytes);
      } catch { return integrityFailure; }
    }
    return { passed: true };
  }),
  "core/critic-independence": withoutVerifiedRuns((ctx) => {
    try { assertValidCriticReportV2(ctx.criticReport, ctx.ledger.contract); return { passed: true, message: criticIndependenceMsg }; }
    catch (e) { return { passed: false, message: (e as Error).message }; }
  }),
};
export const coreValidatorIds: readonly string[] = Object.keys(coreValidatorEvaluators);

export const atOrAfter = (candidate: string, basis: string) => {
  if (!isRfc3339DateTime(candidate) || !isRfc3339DateTime(basis)) return false;
  const c = Date.parse(candidate), b = Date.parse(basis);
  return !Number.isNaN(c) && !Number.isNaN(b) && c >= b;
};

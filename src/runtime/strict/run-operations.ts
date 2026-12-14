import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { addStrictEvidence, beginStrictStep, completeStrictStep, readNextStrictChunk, verifyStrictSkill } from "./reducer.ts";
import { assertValidCriticReportV2, criticReportV2RequiredFields } from "./critic.ts";
import { validateJsonSchema } from "./json-schema.ts";
import { StrictSkillRunError, type EvidenceArtifact, type EvidenceAttribution, type SkillContentChunk, type SkillRunV2 } from "./types.ts";
import { deriveStrictValidatorResults } from "./verification.ts";
import { deriveStrictCertificationProjection, strictCertificationMatches } from "./certification.ts";
import { captureSourceControl } from "./git.ts";
import { ContainedFileReadError, readContainedFile } from "./contained-file.ts";
import type { TrustedValidatorRegistryResolver } from "./validator-registry.ts";
import type { StrictSkillRunStore } from "./store.ts";

const errno = (e: unknown, code: string) => typeof e === "object" && e !== null && (e as { code?: unknown }).code === code;
const digestBytes = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const inferredValidatedAs: Record<string, EvidenceArtifact["validatedAs"]> = {
  "critic-report": "critic-report", "skill-output": "output", "performance-report": "output",
};

export async function ingestEvidence(
  store: StrictSkillRunStore, runId: string,
  input: { sourcePath: string; kind: string; validatedAs?: EvidenceArtifact["validatedAs"]; attributions: EvidenceArtifact["attributions"] },
): Promise<SkillRunV2> {
  const sourcePath = path.resolve(input.sourcePath), root = path.resolve(store.projectRoot);
  if (sourcePath !== root && !sourcePath.startsWith(`${root}${path.sep}`)) throw new StrictSkillRunError("artifact-integrity", "Evidence source must stay inside the project root.");
  let bytes: Buffer;
  try { bytes = (await readContainedFile({ projectRoot: root, target: sourcePath, phase: "ingestion" })).bytes; }
  catch (e) {
    const msg = e instanceof ContainedFileReadError ? e.message : "Evidence source could not be read securely.";
    throw new StrictSkillRunError("artifact-integrity", msg.replace(/^Contained source/, "Evidence source"));
  }
  const sha256 = digestBytes(bytes);
  const relPath = path.join(".skillranger", "runs", runId, "artifacts", sha256.slice(7)).replace(/\\/g, "/");
  const destination = path.join(store.projectRoot, relPath);
  let createdBlob = false;
  try {
    return await store.update(runId, async (run) => {
      const inferred = Object.hasOwn(inferredValidatedAs, input.kind) ? inferredValidatedAs[input.kind] : undefined;
      if (inferred) {
        if (input.validatedAs !== undefined && input.validatedAs !== inferred) {
          throw new StrictSkillRunError("artifact-integrity", `Evidence of kind ${input.kind} cannot be validated as ${input.validatedAs}.`, {
            kind: input.kind, expectedValidatedAs: inferred, receivedValidatedAs: input.validatedAs,
          });
        }
        input = { ...input, validatedAs: inferred };
      }
      if (input.validatedAs !== undefined) {
        const producer = input.attributions.find(({ relation }) => relation === "produced");
        const ledger = run.skillLedgers.find(({ skillId }) => skillId === producer?.skillId);
        if (!ledger) throw new StrictSkillRunError("artifact-integrity", "Schema-validated evidence requires a selected producing skill.");
        let parsed: unknown;
        try { parsed = JSON.parse(bytes.toString("utf8")); }
        catch { throw new StrictSkillRunError("artifact-integrity", "Schema-validated evidence must be valid JSON."); }
        if (input.validatedAs === "critic-report") {
          try { assertValidCriticReportV2(parsed, ledger.contract); }
          catch (e) {
            throw new StrictSkillRunError("artifact-integrity", `Critic report validation failed: ${(e as Error).message}`, {
              contract: "CriticReportV2", expectedSchemaVersion: "2.0", requiredFields: [...criticReportV2RequiredFields],
            });
          }
        } else {
          const errs = validateJsonSchema(ledger.schemaSnapshots[input.validatedAs], parsed);
          if (errs.length > 0) throw new StrictSkillRunError("artifact-integrity", `Evidence schema validation failed: ${errs.join(" ")}`);
        }
      }
      const sourceControl = await captureSourceControl(store.projectRoot, run.sourceControl.mode === "git" ? run.sourceControl.base : undefined);
      const next = addStrictEvidence(run, {
        artifactId: `artifact_${randomUUID()}`, kind: input.kind, path: relPath,
        sourcePath: path.relative(store.projectRoot, sourcePath).replace(/\\/g, "/"),
        sha256, size: bytes.byteLength, sourceControl, attributions: input.attributions,
        ...(input.validatedAs === undefined ? {} : { validatedAs: input.validatedAs }),
      });
      await mkdir(path.dirname(destination), { recursive: true });
      try { await writeFile(destination, bytes, { flag: "wx" }); createdBlob = true; }
      catch (e) {
        if (!errno(e, "EEXIST")) throw e;
        if (digestBytes(await readFile(destination)) !== sha256) throw new StrictSkillRunError("artifact-integrity", "Existing content-addressed artifact is corrupt.");
      }
      return next;
    });
  } catch (e) {
    if (createdBlob) await unlink(destination).catch(() => undefined);
    throw e;
  }
}

export async function readNextChunk(store: StrictSkillRunStore, runId: string, skillId: string): Promise<{ run: SkillRunV2; chunk: SkillContentChunk }> {
  let delivered: ReturnType<typeof readNextStrictChunk> | undefined;
  const run = await store.update(runId, (cur) => { delivered = readNextStrictChunk(cur, skillId); return delivered.run; });
  return { run, chunk: delivered!.chunk };
}

export const beginStep = (store: StrictSkillRunStore, runId: string, skillId: string, stepId: string) =>
  store.update(runId, (cur) => beginStrictStep(cur, skillId, stepId));
export const completeStep = (store: StrictSkillRunStore, runId: string, skillId: string, stepId: string) =>
  store.update(runId, (cur) => completeStrictStep(cur, skillId, stepId));

export async function addStepEvidence(
  store: StrictSkillRunStore, runId: string, skillId: string, stepId: string,
  input: { sourcePath: string; kind: string; validatedAs?: EvidenceArtifact["validatedAs"]; relation: EvidenceAttribution["relation"]; ruleIds: string[] },
): Promise<SkillRunV2> {
  const step = (await store.read(runId)).skillLedgers.find((l) => l.skillId === skillId)?.steps.find(({ id }) => id === stepId);
  const attempt = step?.attempts.at(-1)?.attempt;
  if (step?.status !== "active" || attempt === undefined) throw new StrictSkillRunError("step-out-of-order", `Step ${stepId} is not active.`);
  return ingestEvidence(store, runId, {
    sourcePath: input.sourcePath, kind: input.kind, ...(input.validatedAs === undefined ? {} : { validatedAs: input.validatedAs }),
    attributions: [{ skillId, stepId, attempt, relation: input.relation, ruleIds: input.ruleIds }],
  });
}

export const verifySkill = (
  store: StrictSkillRunStore, runId: string, skillId: string, trustedValidatorRegistry: TrustedValidatorRegistryResolver,
) => store.update(runId, async (run) => {
  const ledger = run.skillLedgers.find((c) => c.skillId === skillId);
  if (!ledger) throw new StrictSkillRunError("run-integrity", `Unknown selected skill ${skillId}.`);
  const registry = trustedValidatorRegistry(run);
  const verifiedRuns = registry.needsVerifiedRuns(ledger.contract) ? await store.listVerifiedRuns() : undefined;
  return verifyStrictSkill(run, skillId, await deriveStrictValidatorResults(store.projectRoot, run, ledger, undefined, registry, { verifiedRuns }));
});

export async function finalizeRun(
  store: StrictSkillRunStore, runId: string, trustedValidatorRegistry: TrustedValidatorRegistryResolver,
): Promise<SkillRunV2> {
  const lock = await store.lock.acquire(runId);
  try {
    const current = await store.readUnlocked(runId);
    if (current.state === "verified") return current;
    const registry = trustedValidatorRegistry(current);
    const usedLedgers = current.skillLedgers.filter((ledger) => ledger.outcome === "used");
    const verifiedRuns = usedLedgers.some((ledger) => registry.needsVerifiedRuns(ledger.contract))
      ? await store.listVerifiedRuns() : undefined;
    for (const ledger of usedLedgers) {
      const derivation = await deriveStrictValidatorResults(store.projectRoot, current, ledger, undefined, registry, { verifiedRuns });
      if (!derivation.artifactIntegrity.passed) {
        throw new StrictSkillRunError("artifact-integrity", derivation.artifactIntegrity.message ?? "Strict evidence integrity failed during finalization.");
      }
      if (!strictCertificationMatches(ledger.verificationReports.at(-1), deriveStrictCertificationProjection(current, ledger, derivation))) {
        throw new StrictSkillRunError("run-integrity", `Latest verification report for ${ledger.skillId} does not match runtime-derived certification evidence.`);
      }
    }
    if (current.skillLedgers.some(({ outcome }) => outcome === undefined)) {
      throw new StrictSkillRunError("run-not-finalizable", "Every selected skill must have a terminal outcome.");
    }
    const nextState = current.skillLedgers.some(({ outcome }) => outcome === "blocked") ? "blocked" : "verified";
    if (nextState === current.state) return current;
    const finalized: SkillRunV2 = { ...structuredClone(current), state: nextState, revision: current.revision + 1, updatedAt: new Date().toISOString() };
    await store.writeUnlocked(finalized);
    return finalized;
  } finally { await store.lock.release(lock); }
}

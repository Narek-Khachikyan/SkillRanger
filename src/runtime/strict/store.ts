import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { RunStore } from "../run-store.ts";
import { assertValidStrictSkillRun } from "./validation.ts";
import { StrictSkillRunError, type EvidenceArtifact, type SkillRunV2, type VerifiedRunDirection } from "./types.ts";
import { resolveCertifiedDirectionArtifact } from "./verification.ts";
import { resolveTrustedValidatorRegistry, type TrustedValidatorRegistryResolver } from "./validator-registry.ts";
import { finalizeRun as finalizeRunOp, ingestEvidence as ingestEvidenceOp, verifySkill as verifySkillOp } from "./run-operations.ts";

const runIdPattern = /^run_[a-z0-9_-]{7,127}$/;
const errno = (e: unknown, code: string) => typeof e === "object" && e !== null && (e as { code?: unknown }).code === code;
const digestBytes = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;

export class StrictSkillRunStore {
  private readonly projectRootInput: string;
  private readonly core: RunStore<SkillRunV2>;
  private readonly trustedValidatorRegistry: TrustedValidatorRegistryResolver;

  get projectRoot(): string { return this.projectRootInput; }
  get lock() { return this.core.lock; }

  constructor(projectRoot: string, trustedValidatorRegistry: TrustedValidatorRegistryResolver = resolveTrustedValidatorRegistry) {
    this.projectRootInput = projectRoot;
    this.trustedValidatorRegistry = trustedValidatorRegistry;
    this.core = new RunStore(projectRoot, {
      runIdPattern, assertValidRun: assertValidStrictSkillRun, write: { unlinkCleanup: "ignore-all" },
      error: {
        invalidRunId: (id) => new StrictSkillRunError("run-integrity", `Invalid run id ${id}.`),
        notFound: (id) => new StrictSkillRunError("run-not-found", `Strict run not found: ${id}.`),
        invalidJson: (id) => new StrictSkillRunError("run-integrity", `Strict run ${id} is not valid JSON.`),
        idMismatch: () => new StrictSkillRunError("run-integrity", "Persisted strict run id mismatch."),
        lock: (msg) => new StrictSkillRunError("run-integrity", msg),
      },
    });
  }

  readUnlocked(runId: string) { return this.core.readUnlocked(runId); }
  writeUnlocked(run: SkillRunV2) { return this.core.writeUnlocked(run); }
  create(run: SkillRunV2) { return this.core.create(run, { alreadyExists: (id) => new StrictSkillRunError("run-integrity", `Strict run already exists: ${id}.`) }); }
  read(runId: string) { return this.core.readUnlocked(runId); }

  async listVerifiedRuns(): Promise<VerifiedRunDirection[]> {
    let entries: string[];
    try { entries = await readdir(path.join(this.projectRoot, ".skillranger", "runs")); }
    catch (e) { if (errno(e, "ENOENT")) return []; throw e; }
    const verified: VerifiedRunDirection[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const runId = entry.slice(0, -5);
      if (!runIdPattern.test(runId)) continue;
      try {
        const run = await this.core.readUnlocked(runId);
        if (run.state !== "verified") continue;
        const dirArt = resolveCertifiedDirectionArtifact(run.skillLedgers, run.artifacts);
        if (!dirArt) continue;
        const bytes = await readFile(path.join(this.projectRoot, dirArt.path));
        if (digestBytes(bytes) !== dirArt.sha256) continue;
        verified.push({ runId, updatedAt: run.updatedAt, directionDigest: dirArt.sha256, direction: JSON.parse(bytes.toString("utf8")) });
      } catch { continue; }
    }
    return verified.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  replace(runId: string, run: SkillRunV2) {
    return this.core.replace(runId, run, {
      idMismatch: () => new StrictSkillRunError("run-integrity", "A strict runtime replacement cannot change the run ID."),
      notAdvanced: () => new StrictSkillRunError("run-integrity", "A strict runtime replacement must advance the revision."),
    });
  }

  update(runId: string, apply: (run: SkillRunV2) => SkillRunV2 | Promise<SkillRunV2>) {
    return this.core.update(runId, apply, {
      prepareNext: (cur, next) => {
        if (next.runId !== runId || next.revision <= cur.revision) throw new StrictSkillRunError("run-integrity", "Strict update must preserve id and advance revision.");
        if (cur.state !== "verified" && next.state === "verified") throw new StrictSkillRunError("run-integrity", "Strict certification must be finalized by the run store.");
        return next;
      },
    });
  }

  ingestEvidence(runId: string, input: { sourcePath: string; kind: string; validatedAs?: EvidenceArtifact["validatedAs"]; attributions: EvidenceArtifact["attributions"] }) {
    return ingestEvidenceOp(this, runId, input);
  }
  verifySkill(runId: string, skillId: string) { return verifySkillOp(this, runId, skillId, this.trustedValidatorRegistry); }
  finalizeRun(runId: string) { return finalizeRunOp(this, runId, this.trustedValidatorRegistry); }
}

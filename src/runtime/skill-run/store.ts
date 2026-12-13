import { type RunFileLockHooks } from "../run-lock.ts";
import { RunStore } from "../run-store.ts";
import { SkillRunError, type SkillRun } from "./types.ts";
import { assertValidSkillRun, runIdPattern } from "./validation.ts";

export class SkillRunStore {
  private readonly projectRootInput: string;
  private readonly core: RunStore<SkillRun>;

  constructor(projectRoot: string, hooks: RunFileLockHooks = {}) {
    this.projectRootInput = projectRoot;
    this.core = new RunStore(projectRoot, {
      runIdPattern, assertValidRun: assertValidSkillRun, hooks, write: { encoding: "utf8", unlinkCleanup: "ignore-enoent" },
      error: {
        invalidRunId: (id) => new SkillRunError("run-integrity", `Invalid run id: ${id}`),
        notFound: (id) => new SkillRunError("run-not-found", `Skill run not found: ${id}`),
        invalidJson: (id) => new SkillRunError("run-integrity", `Skill run ${id} is not valid JSON.`),
        idMismatch: () => new SkillRunError("run-integrity", "Persisted skill run ID does not match its file name."),
        lock: (msg) => new SkillRunError("run-integrity", msg),
        wrapReadError: (err) => new SkillRunError("run-integrity", `Could not read skill run: ${(err as Error).message}`),
      },
    });
  }

  get projectRoot(): string { return this.projectRootInput; }
  read = (runId: string) => this.core.readUnlocked(runId);
  create = (run: SkillRun) => this.core.create(run, {
    beforeLock: (c) => { assertValidSkillRun(c); if (c.revision !== 0) throw new SkillRunError("run-integrity", "A new skill run must start at revision 0."); },
    alreadyExists: (id) => new SkillRunError("run-integrity", `Skill run already exists: ${id}`),
  });
  replace = (runId: string, run: SkillRun) => this.core.replace(runId, run, {
    idMismatch: () => new SkillRunError("run-integrity", "A runtime replacement cannot change the run ID."),
    notAdvanced: () => new SkillRunError("run-integrity", "A runtime replacement must advance the revision."),
  });
  update = (runId: string, apply: (run: SkillRun) => SkillRun | Promise<SkillRun>) => this.core.update(runId, apply, {
    prepareNext: (cur, reduced) => {
      if (reduced.runId !== runId) throw new SkillRunError("run-integrity", "A run update cannot change the run ID.");
      return { ...reduced, revision: cur.revision + 1 };
    },
  });
}

export { lockTimeoutMs, staleLockMs } from "../run-lock.ts";

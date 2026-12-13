import { readFile } from "node:fs/promises";
import path from "node:path";
import { SkillRunStore } from "./skill-run/store.ts";
import type { SkillRun } from "./skill-run/types.ts";
import { StrictSkillRunStore } from "./strict/store.ts";
import type { SkillRunV2 } from "./strict/types.ts";

const runIdPattern = /^run_[a-z0-9_-]{7,127}$/;
export type PersistedRunReadErrorCode = "invalid-run-id" | "run-not-found" | "invalid-persisted-json";

export class PersistedRunReadError extends Error {
  readonly code: PersistedRunReadErrorCode;
  constructor(code: PersistedRunReadErrorCode, message: string) {
    super(message);
    this.name = "PersistedRunReadError";
    this.code = code;
  }
}

export type PersistedRun = { runtime: "lifecycle-v1"; run: SkillRun } | { runtime: "strict-v2"; run: SkillRunV2 };

export const persistedRunRuntime = (value: unknown): PersistedRun["runtime"] =>
  (value as { schemaVersion?: unknown })?.schemaVersion === "2.0" ? "strict-v2" : "lifecycle-v1";

export async function readPersistedRun(projectRoot: string, runId: string): Promise<PersistedRun> {
  if (!runIdPattern.test(runId)) throw new PersistedRunReadError("invalid-run-id", `Invalid run id ${runId}.`);
  let source: string;
  try { source = await readFile(path.join(projectRoot, ".skillranger", "runs", `${runId}.json`), "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new PersistedRunReadError("run-not-found", `Skill run not found: ${runId}.`);
    throw new PersistedRunReadError("invalid-persisted-json", `Skill run ${runId} is not valid persisted JSON.`);
  }
  let parsed: unknown;
  try { parsed = JSON.parse(source); }
  catch { throw new PersistedRunReadError("invalid-persisted-json", `Skill run ${runId} is not valid persisted JSON.`); }
  return persistedRunRuntime(parsed) === "strict-v2"
    ? { runtime: "strict-v2", run: await new StrictSkillRunStore(projectRoot).read(runId) }
    : { runtime: "lifecycle-v1", run: await new SkillRunStore(projectRoot).read(runId) };
}

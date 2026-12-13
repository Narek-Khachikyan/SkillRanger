import { readFile } from "node:fs/promises";
import path from "node:path";
import { startPreparedSkillRun } from "../runs/start.ts";
import {
  completeSkillRun, recordSkillRead, resolveSkillRunClarifications, SkillRunError,
  skillRunNoticeText, SkillRunStore, startSkillRunExecution, verificationNoticeFor,
  verifySkillRun, type SkillRun, type SkillRunArtifact, type SkillRunNotice,
} from "../runtime/skill-run/index.ts";
import type { VerificationReport } from "../runtime/types.ts";
import {
  StrictSkillRunError, StrictSkillRunStore, beginStrictStep, completeStrictStep,
  readNextStrictChunk, startPreparedStrictSkillRun, type SkillRunV2,
} from "../runtime/strict/index.ts";
import { finalizeStrictRunRefreshingDiversificationLog } from "../domains/frontend/design/diversification-log.ts";

export type RunCliInput = { command?: string; positionals: string[]; flags: Record<string, string | boolean>; registryRoot: string };

const remediationByCode: Record<string, string> = {
  "run-not-found": "Check the run ID and project path, then retry.",
  "invalid-transition": "Inspect the run and complete the required preceding lifecycle command before retrying.",
  "mandatory-skill-unread": "Record a read for every mandatory selected skill using run:record-read.",
  "stale-skill-checksum": "Restart the run to select the current registry snapshot, then read that exact skill version.",
  "clarification-required": "Answer every required clarification, or explicitly decline allowed fields with assumptions.",
  "verification-blocked": "Resolve hard findings and provide a passed report with non-empty verification evidence.",
  "run-integrity": "Inspect the run and supplied JSON artifacts, correct the inconsistent data, then retry.",
  "strict-contract-missing": "Install or select a strict-compatible skill contract, then start a new strict run.",
  "strict-skill-not-installed": "Install the exact selected skill version and checksum before starting the strict run.",
  "skill-content-unread": "Call run:read-next until every required content chunk has a receipt.",
  "step-out-of-order": "Inspect the run and execute only the next pending strict step.",
  "evidence-missing": "Add every evidence kind required by the active step before completing it.",
  "unknown-rule-id": "Use only canonical rule IDs from the snapshotted execution contract.",
  "artifact-integrity": "Provide a real project file and retry evidence ingestion.",
  "hard-gate-failed": "Complete the generated bounded repair request and submit fresh evidence.",
  "repair-limit": "Inspect the exhausted repair history and resolve the blocker in a new run.",
  "run-not-finalizable": "Finish every selected skill as used, no-op, or blocked before finalizing.",
  "run-blocked": "Inspect blockedSkills, resolve every unmet prerequisite or failed hard gate, and start a new run.",
};

const fail = (message: string): never => { throw new SkillRunError("run-integrity", message); };

const flag = (flags: RunCliInput["flags"], name: string): string => {
  const value = flags[name];
  if (typeof value !== "string" || value.trim() === "") return fail(`--${name} requires a value.`);
  return value;
};

const readJson = async <T>(filePath: string, label: string): Promise<T> => {
  try { return JSON.parse(await readFile(filePath, "utf8")) as T; }
  catch (error) { return fail(`Could not read ${label} at ${filePath}: ${error instanceof Error ? error.message : String(error)}`); }
};

const parseArtifacts = (value: string | boolean | undefined): SkillRunArtifact[] => {
  if (value === undefined) return [];
  if (typeof value !== "string" || value.trim() === "") return fail("--artifacts must be a comma-separated name=path list.");
  return value.split(",").map((entry) => {
    const sep = entry.indexOf("=");
    const kind = sep < 0 ? "" : entry.slice(0, sep).trim();
    const artifactPath = sep < 0 ? "" : entry.slice(sep + 1).trim();
    if (!kind || !artifactPath) return fail("--artifacts must be a comma-separated name=path list.");
    return { kind, path: artifactPath, description: kind };
  });
};

type RunCommandResult =
  | SkillRun | SkillRunV2
  | { run: SkillRunV2; chunk: SkillRunV2["skillLedgers"][number]["contentChunks"][number] }
  | { run: SkillRun; notices: SkillRunNotice[] };

const printRun = (result: RunCommandResult, json: boolean) => {
  const run = "run" in result ? result.run : result;
  if (json) console.log(JSON.stringify({ ok: true, ...("run" in result ? result : { run }) }, null, 2));
  else {
    console.log(`${run.runId}: ${run.state}`);
    if ("notices" in result) for (const notice of result.notices) console.log(`Notice: ${skillRunNoticeText[notice]}`);
  }
};

const printError = (error: SkillRunError | StrictSkillRunError, json: boolean) => {
  const remediation = remediationByCode[error.code] ?? remediationByCode["run-integrity"];
  const details = error instanceof StrictSkillRunError ? error.details : undefined;
  if (json) {
    console.error(JSON.stringify({ ok: false, error: { code: error.code, message: error.message, remediation, ...(details === undefined ? {} : { details }) } }));
  } else {
    console.error(`[${error.code}] ${error.message}`);
    if (details !== undefined) console.error(`Details: ${JSON.stringify(details)}`);
    console.error(`Remediation: ${remediation}`);
  }
};

type RunContext = { input: RunCliInput; projectRoot: string; store: SkillRunStore; strictStore: StrictSkillRunStore; runId: () => string };

const runHandlers: Record<string, (ctx: RunContext) => Promise<RunCommandResult>> = {
  "run:start": async ({ input, projectRoot }) => {
    const base = {
      projectRoot, registryRoot: input.registryRoot, targetAgent: flag(input.flags, "target"),
      domain: flag(input.flags, "domain"), intent: flag(input.flags, "intent"), storeRawIntent: Boolean(input.flags["store-intent"]),
    };
    if (input.flags.strict) {
      const skillInputs = typeof input.flags.inputs === "string"
        ? await readJson<Record<string, Record<string, unknown>>>(path.resolve(input.flags.inputs), "strict inputs")
        : input.flags.inputs === undefined ? {} : fail("--inputs requires a path.");
      const hostCapabilities = typeof input.flags.capabilities === "string"
        ? input.flags.capabilities.split(",").map((v) => v.trim()).filter(Boolean)
        : input.flags.capabilities === undefined ? [] : fail("--capabilities requires a comma-separated value.");
      return startPreparedStrictSkillRun({ ...base, skillInputs, hostCapabilities });
    }
    const designBrief = typeof input.flags.brief === "string"
      ? await readJson<unknown>(path.resolve(input.flags.brief), "brief")
      : input.flags.brief === undefined ? undefined : fail("--brief requires a path.");
    return startPreparedSkillRun({ ...base, ...(designBrief === undefined ? {} : { artifacts: { designBrief } }) });
  },
  "run:inspect": async ({ projectRoot, store, strictStore, runId }) => {
    const id = runId();
    const persistedPath = path.join(projectRoot, ".skillranger", "runs", `${id}.json`);
    let persisted: { schemaVersion?: string };
    try { persisted = JSON.parse(await readFile(persistedPath, "utf8")) as { schemaVersion?: string }; }
    catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") throw new SkillRunError("run-not-found", `Skill run not found: ${id}.`);
      return fail(`Could not read skill run at ${persistedPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (persisted.schemaVersion === "2.0") return strictStore.read(id);
    const run = await store.read(id);
    const notice = verificationNoticeFor(run);
    return { run, notices: notice === undefined ? [] : [notice] };
  },
  "run:read-next": async ({ input, strictStore, runId }) => {
    const skillId = flag(input.flags, "skill");
    let chunk: SkillRunV2["skillLedgers"][number]["contentChunks"][number] | undefined;
    const run = await strictStore.update(runId(), (current) => { const r = readNextStrictChunk(current, skillId); chunk = r.chunk; return r.run; });
    return { run, chunk: chunk! };
  },
  "run:step:begin": ({ input, strictStore, runId }) => strictStore.update(runId(), (r) => beginStrictStep(r, flag(input.flags, "skill"), flag(input.flags, "step"))),
  "run:step:complete": ({ input, strictStore, runId }) => strictStore.update(runId(), (r) => completeStrictStep(r, flag(input.flags, "skill"), flag(input.flags, "step"))),
  "run:evidence:add": async ({ input, strictStore, runId }) => {
    const id = runId();
    const skillId = flag(input.flags, "skill");
    const stepId = flag(input.flags, "step");
    const ledger = (await strictStore.read(id)).skillLedgers.find((c) => c.skillId === skillId);
    const step = ledger?.steps.find((c) => c.id === stepId);
    const attempt = step?.attempts.at(-1);
    if (!ledger || !step || step.status !== "active" || !attempt) throw new StrictSkillRunError("step-out-of-order", `Step ${stepId} is not active.`);
    const ruleIds = typeof input.flags.rules === "string" ? input.flags.rules.split(",").map((v) => v.trim()).filter(Boolean) : step.ruleIds;
    const validatedAs = input.flags["validated-as"];
    if (validatedAs !== undefined && validatedAs !== "input" && validatedAs !== "output" && validatedAs !== "critic-report") {
      throw new StrictSkillRunError("artifact-integrity", "--validated-as must be input, output, or critic-report.");
    }
    return strictStore.ingestEvidence(id, {
      sourcePath: path.resolve(flag(input.flags, "path")), kind: flag(input.flags, "kind"),
      ...(validatedAs === undefined ? {} : { validatedAs }),
      attributions: [{ skillId, stepId, attempt: attempt.attempt, relation: "produced", ruleIds }],
    });
  },
  "run:skill:verify": ({ input, strictStore, runId }) => strictStore.verifySkill(runId(), flag(input.flags, "skill")),
  "run:finalize": ({ projectRoot, strictStore, runId }) => finalizeStrictRunRefreshingDiversificationLog(projectRoot, strictStore, runId()),
  "run:record-read": async ({ input, store, runId }) => {
    const id = runId();
    const skillId = flag(input.flags, "skill");
    const selected = (await store.read(id)).selectedSkills.find((s) => s.skillId === skillId);
    if (!selected) return fail(`Skill ${skillId} is not in the selected snapshot.`);
    return recordSkillRead(store, id, { skillId, checksum: selected.checksum });
  },
  "run:resolve-clarifications": async ({ input, store, runId }) =>
    resolveSkillRunClarifications(store, runId(), await readJson<{
      answers: Array<{ questionId: string; answer: string }>; declinedFields: string[]; assumptions: string[];
    }>(path.resolve(flag(input.flags, "answers")), "clarification answers")),
  "run:begin": ({ store, runId }) => startSkillRunExecution(store, runId()),
  "run:complete": ({ input, store, runId }) => {
    const status = flag(input.flags, "status");
    if (status !== "implemented" && status !== "failed" && status !== "blocked") return fail("--status must be implemented, failed, or blocked.");
    return completeSkillRun(store, runId(), { status, artifacts: parseArtifacts(input.flags.artifacts) });
  },
  "run:verify": async ({ input, store, runId }) => {
    const reportPath = path.resolve(flag(input.flags, "report"));
    return verifySkillRun(store, runId(), { reportPath, report: await readJson<VerificationReport>(reportPath, "verification report") });
  },
};

export const handleRunCliCommand = async (input: RunCliInput): Promise<boolean> => {
  const handler = input.command ? runHandlers[input.command] : undefined;
  if (!handler) return false;
  const json = Boolean(input.flags.json);
  try {
    const projectRoot = path.resolve(input.positionals[0] ?? ".");
    printRun(await handler({ input, projectRoot, store: new SkillRunStore(projectRoot), strictStore: new StrictSkillRunStore(projectRoot), runId: () => flag(input.flags, "run") }), json);
  } catch (error) {
    const lifecycleError = error instanceof SkillRunError || error instanceof StrictSkillRunError
      ? error : new SkillRunError("run-integrity", error instanceof Error ? error.message : String(error));
    printError(lifecycleError, json);
    process.exitCode = 1;
  }
  return true;
};

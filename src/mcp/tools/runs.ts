import "../../domains/bundled.ts";
import { PersistedRunReadError, readPersistedRun } from "../../runtime/persisted-run.ts";
import { startPreparedSkillRun } from "../../runs/start.ts";
import {
  completeSkillRun, recordSkillRead, resolveSkillRunClarifications, SkillRunError,
  skillRunNoticeText, SkillRunStore, startSkillRunExecution, verificationNoticeFor,
  verifySkillRun, type SkillRun, type SkillRunArtifact,
} from "../../runtime/skill-run/index.ts";
import type { VerificationReport } from "../../runtime/types.ts";
import { verificationReportInputSchema } from "../../runtime/skill-run/report-schema.ts";
import { startPreparedStrictSkillRun, StrictSkillRunError, StrictSkillRunStore, type SkillRunV2 } from "../../runtime/strict/index.ts";
import {
  addStepEvidence, beginStep as beginStrictStepService, completeStep as completeStrictStepService,
  readNextChunk as readNextChunkService, verifySkill as verifyStrictSkillService,
} from "../../runtime/strict/run-operations.ts";
import { resolveTrustedValidatorRegistry } from "../../runtime/strict/validator-registry.ts";
import { finalizeStrictRunRefreshingDiversificationLog } from "../../domains/frontend/design/diversification-log.ts";
import {
  McpToolError, mcpToolEffects, type JsonObject, type McpToolDefinition,
  type McpToolEffectMetadata, type McpToolErrorCode, type McpToolHandler,
} from "./types.ts";
import {
  projectRootProperty, registryRootProperty, requireObject, requireString,
  requireStringArray, resolveProjectRoot, resolveRegistryRoot, str, strArr, strictObj, toolDef,
} from "./utils.ts";

export const mapSkillRunError = (error: SkillRunError): McpToolError => {
  const code: McpToolErrorCode = error.code;
  return new McpToolError(code, error.message, { lifecycleCode: error.code, ...error.details });
};

const withSkillRunErrors = (handler: McpToolHandler): McpToolHandler => async (args) => {
  try { return await handler(args); }
  catch (error) {
    if (error instanceof SkillRunError) throw mapSkillRunError(error);
    if (error instanceof StrictSkillRunError) {
      const code: McpToolErrorCode = error.code;
      throw new McpToolError(code, error.message, { lifecycleCode: error.code, ...error.details });
    }
    throw error;
  }
};

const runResult = (run: SkillRun | SkillRunV2, extra?: JsonObject) => ({
  content: [{ type: "text" as const, text: `${run.runId}: ${run.state}` }],
  structuredContent: extra && Object.keys(extra).length > 0 ? { run, ...extra } : run,
  isError: false,
});

const strictStore = (args: JsonObject) => new StrictSkillRunStore(resolveProjectRoot(args.projectRoot));
const lifecycleStore = (args: JsonObject) => new SkillRunStore(resolveProjectRoot(args.projectRoot));
const req = (args: JsonObject, key: string) => requireString(args[key], key);

const asStoreIntent = (value: unknown): boolean => {
  if (value === undefined) return false;
  if (typeof value === "boolean") return value;
  throw new McpToolError("invalid-arguments", "storeIntent must be a boolean.", { argument: "storeIntent" });
};

const asClarificationAnswers = (value: unknown) => {
  if (!Array.isArray(value)) throw new McpToolError("invalid-arguments", "answers must be an array.", { argument: "answers" });
  return value.map((entry, i) => {
    const a = requireObject(entry, `answers[${i}]`);
    return { questionId: requireString(a.questionId, `answers[${i}].questionId`), answer: requireString(a.answer, `answers[${i}].answer`) };
  });
};

const asArtifacts = (value: unknown): SkillRunArtifact[] => {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new McpToolError("invalid-arguments", "artifacts must be an array.", { argument: "artifacts" });
  return value.map((entry, i) => {
    const a = requireObject(entry, `artifacts[${i}]`);
    const p = a.path === undefined ? undefined : requireString(a.path, `artifacts[${i}].path`);
    return { kind: requireString(a.kind, `artifacts[${i}].kind`), ...(p === undefined ? {} : { path: p }), description: requireString(a.description, `artifacts[${i}].description`) };
  });
};

const startRun: McpToolHandler = async (args) => {
  const base = {
    projectRoot: resolveProjectRoot(args.projectRoot),
    registryRoot: resolveRegistryRoot(args.registryRoot),
    targetAgent: req(args, "targetAgent"),
    domain: req(args, "domain"),
    intent: req(args, "intent"),
    storeRawIntent: asStoreIntent(args.storeIntent),
  };
  if (args.strict === true) {
    return runResult(await startPreparedStrictSkillRun({
      ...base,
      skillInputs: args.skillInputs === undefined ? {} : requireObject(args.skillInputs, "skillInputs") as Record<string, Record<string, unknown>>,
      hostCapabilities: args.hostCapabilities === undefined ? [] : requireStringArray(args.hostCapabilities, "hostCapabilities"),
    }));
  }
  const designBrief = args.designBrief === undefined ? undefined : requireObject(args.designBrief, "designBrief");
  return runResult(await startPreparedSkillRun({ ...base, ...(designBrief === undefined ? {} : { artifacts: { designBrief } }) }));
};

const readNextChunk: McpToolHandler = async (args) => {
  const { run, chunk } = await readNextChunkService(strictStore(args), req(args, "runId"), req(args, "skillId"));
  return runResult(run, { chunk });
};

const beginStep: McpToolHandler = async (args) => runResult(await beginStrictStepService(strictStore(args), req(args, "runId"), req(args, "skillId"), req(args, "stepId")));
const completeStep: McpToolHandler = async (args) => runResult(await completeStrictStepService(strictStore(args), req(args, "runId"), req(args, "skillId"), req(args, "stepId")));
const verifyStrict: McpToolHandler = async (args) => runResult(await verifyStrictSkillService(strictStore(args), req(args, "runId"), req(args, "skillId"), resolveTrustedValidatorRegistry));
const finalizeStrict: McpToolHandler = async (args) => {
  const projectRoot = resolveProjectRoot(args.projectRoot);
  return runResult(await finalizeStrictRunRefreshingDiversificationLog(projectRoot, new StrictSkillRunStore(projectRoot), req(args, "runId")));
};

const addEvidence: McpToolHandler = async (args) => {
  const relation = args.relation === undefined ? "produced" : req(args, "relation");
  if (relation !== "produced" && relation !== "informed" && relation !== "verified") throw new McpToolError("invalid-arguments", "relation must be produced, informed, or verified.");
  const validatedAs = args.validatedAs === undefined ? undefined : req(args, "validatedAs");
  if (validatedAs !== undefined && validatedAs !== "input" && validatedAs !== "output" && validatedAs !== "critic-report") {
    throw new McpToolError("invalid-arguments", "validatedAs must be input, output, or critic-report.");
  }
  return runResult(await addStepEvidence(strictStore(args), req(args, "runId"), req(args, "skillId"), req(args, "stepId"), {
    sourcePath: req(args, "sourcePath"), kind: req(args, "kind"), ...(validatedAs === undefined ? {} : { validatedAs }),
    relation, ruleIds: requireStringArray(args.ruleIds, "ruleIds"),
  }));
};

const recordRead: McpToolHandler = async (args) =>
  runResult(await recordSkillRead(lifecycleStore(args), req(args, "runId"), { skillId: req(args, "skillId"), checksum: req(args, "checksum") }));

const resolveClarifications: McpToolHandler = async (args) => runResult(await resolveSkillRunClarifications(lifecycleStore(args), req(args, "runId"), {
  answers: asClarificationAnswers(args.answers),
  declinedFields: requireStringArray(args.declinedFields, "declinedFields"),
  assumptions: requireStringArray(args.assumptions, "assumptions"),
}));

const beginExecution: McpToolHandler = async (args) => runResult(await startSkillRunExecution(lifecycleStore(args), req(args, "runId")));

const completeRun: McpToolHandler = async (args) => {
  const status = req(args, "status");
  if (status !== "implemented" && status !== "failed" && status !== "blocked") {
    throw new McpToolError("invalid-arguments", "status must be implemented, failed, or blocked.", { argument: "status" });
  }
  const completed = await completeSkillRun(lifecycleStore(args), req(args, "runId"), { status, artifacts: asArtifacts(args.artifacts) });
  const result = runResult(completed.run, { notices: completed.notices });
  return completed.notices.length === 0
    ? result
    : { ...result, content: [...result.content, { type: "text" as const, text: completed.notices.map((n) => skillRunNoticeText[n]).join(" ") }] };
};

const verifyRun: McpToolHandler = async (args) =>
  runResult(await verifySkillRun(lifecycleStore(args), req(args, "runId"), { reportPath: req(args, "reportPath"), report: requireObject(args.report, "report") as VerificationReport }));

const inspectRun: McpToolHandler = async (args) => {
  const projectRoot = resolveProjectRoot(args.projectRoot);
  const runId = req(args, "runId");
  if (!/^run_[a-z0-9_-]{7,127}$/.test(runId)) throw new McpToolError("run-integrity", `Invalid run id ${runId}.`);
  let persisted: Awaited<ReturnType<typeof readPersistedRun>>;
  try { persisted = await readPersistedRun(projectRoot, runId); }
  catch (error) {
    if (error instanceof PersistedRunReadError) throw new McpToolError(error.code === "run-not-found" ? "run-not-found" : "run-integrity", error.message);
    throw error;
  }
  if (persisted.runtime === "strict-v2") return runResult(persisted.run);
  const result = runResult(persisted.run);
  const notice = verificationNoticeFor(persisted.run);
  return notice === undefined ? result : { ...result, content: [...result.content, { type: "text" as const, text: skillRunNoticeText[notice] }] };
};

const runIdProps = { projectRoot: projectRootProperty, runId: str("Skill run id.") };
const runToolSpecs: Array<[string, string, JsonObject, string[], string, McpToolEffectMetadata?]> = [
  ["record_skill_read", "Record Skill Read", { skillId: str(), checksum: str() }, ["skillId", "checksum"],
    "Record checksum attestation for a selected skill. This does not deliver skill content and cannot establish authoritative verified provenance; use prepare_task and read_run_skill_file for that workflow."],
  ["resolve_skill_run_clarifications", "Resolve Skill Run Clarifications", {
    answers: { type: "array", items: strictObj({ questionId: str(), answer: str() }, ["questionId", "answer"]) },
    declinedFields: strArr(), assumptions: strArr(),
  }, ["answers", "declinedFields", "assumptions"],
    "Resolve runtime clarifications only after every mandatory router read completes. Use the runtime run ID, not the router run ID; provide an answer or an allowed explicit assumption for every required field."],
  ["begin_skill_run_execution", "Begin Skill Run Execution", {}, [],
    "Lifecycle-v1 only. Transition a lifecycle-v1 runtime run into execution after every mandatory router read and any runtime clarification have completed. A strict-v2 run is rejected; use begin_skill_step instead."],
  ["complete_skill_run", "Complete Skill Run", {
    status: str(undefined, { enum: ["implemented", "failed", "blocked"] }),
    artifacts: { type: "array", items: strictObj({ kind: str(), path: str(), description: str() }, ["kind", "description"]) },
  }, ["status"],
    "Lifecycle-v1 only. Complete execution with a lifecycle status and JSON-native artifacts. When the run's policy has verificationRequired, verify_skill_run is mandatory: a run closed as implemented without recorded verification carries the verification-required-unrecorded notice here and on inspect_skill_run until an outcome is recorded, and a run closed without recorded verification is incomplete. Name outcomes only from the persisted run via inspect_skill_run. A strict-v2 run is rejected; use complete_skill_step and finalize_skill_run instead."],
  ["verify_skill_run", "Verify Skill Run", {
    reportPath: str("Project-contained path the server writes the canonical verification report (or blocked status record) to."),
    report: { ...verificationReportInputSchema, description: "Verification report matching the published shape. Per-run required universalContracts fields come from policy.artifacts.coreOutputContracts on inspect_skill_run. On invalid form, the error carries every problem in details.problems; on unsatisfied contracts, details.requiredContractFields." },
  }, ["reportPath", "report"],
    "Lifecycle-v1 only. Record a JSON-native verification report for an implemented lifecycle-v1 run. Mandatory when the run's policy has verificationRequired: record any allowed outcome, including implemented-unverified, or report the run as incomplete. A verified outcome requires real project-contained evidence, mandatory skill content delivered by the SkillRanger router, and satisfied always-on guidance output contracts: the report's universalContracts section must supply every required field declared by the run's core (universal) skills or verification is blocked. reportPath must stay inside the project root; the server writes the canonical report file there on success and a verification-blocked status record on block, so never author report outcome files yourself. A strict-v2 run is rejected; use verify_skill instead.",
    mcpToolEffects.runStateAndContainedWrite],
  ["inspect_skill_run", "Inspect Skill Run", {}, [],
    "Read the current persisted skill run state. Accepts both lifecycle-v1 and strict-v2 runs. The structured content is exactly the persisted run; when a lifecycle-v1 run requires verification and none is recorded, the response content also carries the verification-required-unrecorded notice.",
    mcpToolEffects.readOnly],
  ["read_next_skill_chunk", "Read Next Skill Chunk", { skillId: str() }, ["skillId"],
    "Deliver the next mandatory chunk of one selected skill in a strict v2 run. Call it repeatedly until the skill reports no remaining chunks; a skill that is not fully delivered cannot be stepped or verified."],
  ["begin_skill_step", "Begin Skill Step", { skillId: str(), stepId: str() }, ["skillId", "stepId"],
    "Open one declared step of a delivered skill in a strict v2 run. Exactly one step at a time carries evidence, and the step must be opened before add_skill_evidence accepts anything for it."],
  ["add_skill_evidence", "Add Skill Evidence", {
    skillId: str(), stepId: str(), sourcePath: str(), kind: str(),
    validatedAs: str("Inferred from kind for the artifacts verification looks up by validatedAs: critic-report is validated as a CriticReportV2, and skill-output against the skill output schema. Sending this field for those kinds is optional; sending a conflicting value is rejected."),
    relation: str(undefined, { enum: ["produced", "informed", "verified"] }), ruleIds: strArr(),
  }, ["skillId", "stepId", "sourcePath", "kind", "ruleIds"],
    "Attach one attributed, project-contained evidence artifact to the open strict v2 step, naming the rule ids it satisfies. Evidence is what verify_skill checks; a step without it cannot support a verified run."],
  ["complete_skill_step", "Complete Skill Step", { skillId: str(), stepId: str() }, ["skillId", "stepId"],
    "Close the open strict v2 step once its evidence is attached. Every declared step of a skill must be closed before that skill can be verified."],
  ["verify_skill", "Verify Skill", { skillId: str() }, ["skillId"],
    "Verify one skill of a strict v2 run against its declared steps, attached evidence, and output schema. A failed verification leaves the run unverified: report the failed state rather than describing the work as done."],
  ["finalize_skill_run", "Finalize Skill Run", {}, [],
    "Finalize a strict v2 run after every selected skill is verified. This is the only call that can produce a certifying result. A run-blocked error means no verified result exists: report its userMessage and blockedSkills verbatim and never describe the run as passed, processed, or complete."],
];

export const runToolDefinitions: McpToolDefinition[] = [
  toolDef(
    mcpToolEffects.runStateWrite,
    "start_skill_run",
    "Start Skill Run",
    "Low-level compatibility path for preparing and persisting a skill run from project signals, intent, and domain policy. Use prepare_task for authoritative routing and content delivery.",
    strictObj({
      projectRoot: projectRootProperty, registryRoot: registryRootProperty, targetAgent: str(), domain: str(), intent: str(),
      designBrief: { type: "object" }, storeIntent: { type: "boolean" }, strict: { type: "boolean" }, skillInputs: { type: "object" }, hostCapabilities: strArr(),
    }, ["targetAgent", "domain", "intent"]),
  ),
  ...runToolSpecs.map(([name, title, properties, required, description, effect = mcpToolEffects.runStateWrite]) =>
    toolDef(effect, name, title, description, strictObj({ ...runIdProps, ...properties }, ["runId", ...required]))),
];

export const runToolHandlers: Record<string, McpToolHandler> = Object.fromEntries(
  Object.entries({
    start_skill_run: startRun, record_skill_read: recordRead, resolve_skill_run_clarifications: resolveClarifications,
    begin_skill_run_execution: beginExecution, complete_skill_run: completeRun, verify_skill_run: verifyRun,
    inspect_skill_run: inspectRun, read_next_skill_chunk: readNextChunk, begin_skill_step: beginStep,
    add_skill_evidence: addEvidence, complete_skill_step: completeStep, verify_skill: verifyStrict, finalize_skill_run: finalizeStrict,
  }).map(([name, handler]) => [name, withSkillRunErrors(handler)]),
);

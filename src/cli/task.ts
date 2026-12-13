import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { loadRouterConfig } from "../config/index.ts";
import { createRuntimeBridgedRouterReader, prepareTask, RouterPrepareError } from "../router/index.ts";
import { SkillInputsError, validateSkillInputs } from "../router/skill-inputs.ts";
import { limitedDeterministicFallbackMode, semanticRecallLimitedWarning, type PrepareTaskCoreInput, type PrepareTaskResult, type ReadRunSkillFileInput, type RouterExplanation, type RouterSkillRole } from "../router/types.ts";
import { RouterReaderError } from "../router/reader.ts";
import { isCanonicalId } from "../router/canonical.ts";

type Flags = Record<string, string | boolean>;
const maxJsonFileBytes = 256_000;
const statusExitCode: Record<string, number> = {
  clarification_required: 2, decomposition_required: 3, no_matching_skills: 4, strict_requirements_unmet: 5, context_budget_exceeded: 6,
};

class TaskCliError extends Error { readonly code = "invalid-arguments"; }
const invalid = (message: string): never => { throw new TaskCliError(message); };

const required = (flags: Flags, name: string): string => {
  const v = flags[name];
  return typeof v === "string" && v.trim() !== "" ? v : invalid(`--${name} is required.`);
};
const optional = (flags: Flags, name: string): string | undefined => {
  const v = flags[name];
  if (v === undefined) return undefined;
  return typeof v === "string" && v.trim() !== "" ? v : invalid(`--${name} requires a value.`);
};

const jsonFile = async (value: string, label: string): Promise<unknown> => {
  let handle;
  try {
    handle = await open(path.resolve(value), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const meta = await handle.stat();
    if (!meta.isFile()) invalid(`${label} must be a regular file.`);
    if (meta.size > maxJsonFileBytes) invalid(`${label} exceeds ${maxJsonFileBytes} bytes.`);
    const buf = Buffer.alloc(maxJsonFileBytes + 1);
    let offset = 0;
    while (offset < buf.byteLength) {
      const { bytesRead } = await handle.read(buf, offset, buf.byteLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxJsonFileBytes) invalid(`${label} exceeds ${maxJsonFileBytes} bytes.`);
    return JSON.parse(buf.subarray(0, offset).toString("utf8")) as unknown;
  } catch (error) {
    if (error instanceof TaskCliError) throw error;
    return invalid(`Could not read ${label}: ${error instanceof Error ? error.message : String(error)}`);
  } finally { await handle?.close(); }
};

const parseSkillInputs = async (filePath: string, registryRoot: string) => {
  const value = await jsonFile(filePath, "skill inputs");
  try { return await validateSkillInputs(value, registryRoot); }
  catch (error) { if (error instanceof SkillInputsError) invalid(error.message); throw error; }
};

const parseAnswers = async (filePath: string) => {
  const value = await jsonFile(filePath, "clarification answers");
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalid("clarification answers must be a JSON object.");
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0 || entries.length > 8) invalid("clarification answers must contain between 1 and 8 entries.");
  const badEntry = "clarification answers must map canonical question IDs to non-empty option values of at most 128 characters.";
  return entries.map(([questionId, answer]) => {
    if (typeof answer !== "string" || !isCanonicalId(questionId) || answer.length < 1 || answer.length > 128) invalid(badEntry);
    return { questionId, value: answer as string };
  });
};

const selectedList = (r: Extract<PrepareTaskResult, { status: "prepared" }>) => [
  r.selections.primary, ...r.selections.environment, ...r.selections.companions, ...r.selections.verification, ...r.selections.agentContext,
];

const explanationFor = (result: PrepareTaskResult): RouterExplanation => {
  const selectedRoles: Record<RouterSkillRole, string[]> = { environment: [], primary: [], companion: [], verification: [], "agent-context": [] };
  if (!("routing" in result)) return { deterministicKey: `sha256:${"0".repeat(64)}`, domains: [], candidates: [], selectedRoles, omitted: [] };
  const selected = result.status === "prepared" ? selectedList(result) : [];
  for (const s of selected) selectedRoles[s.role].push(s.skillId);
  return {
    deterministicKey: result.routing.deterministicKey,
    domains: result.routing.domains.map(({ id, confidence, reasons }) => ({ id, score: confidence, reasonCodes: reasons })),
    candidates: selected.map(({ skillId, score }) => ({ skillId, score })),
    selectedRoles, omitted: [],
  };
};

const print = (value: unknown, json: boolean, explain = false) => {
  const result = value as PrepareTaskResult;
  if (json) { console.log(JSON.stringify(explain && "routing" in result ? { ...result, explanation: explanationFor(result) } : value, null, 2)); return; }
  if ("routing" in result && result.routing.mode === limitedDeterministicFallbackMode) {
    console.log(`Warning: limited deterministic fallback (${semanticRecallLimitedWarning}) — semantic recall is limited and not equivalent to model-assisted routing.`);
  }
  if (result.status !== "prepared") { console.log(result.status === "no_matching_skills" ? result.suggestedAction : result.status); return; }
  const primary = result.routing.domains.find(({ role }) => role === "primary");
  console.log([
    `Prepared${primary ? ` ${primary.id} (${Math.round(primary.confidence * 100)}%)` : ""}.`,
    `Router run: ${result.run.routerRunId}`,
    `Runtime run: ${result.run.runtimeRunId}`,
    `Mandatory reads: ${result.requiredReads.length}`,
    ...(explain ? selectedList(result).map((s) => `${s.role}: ${s.skillId} - ${s.reasons.join("; ")}`) : []),
  ].join("\n"));
};

export const handleTaskCliCommand = async (input: { command?: string; positionals: string[]; flags: Flags; registryRoot: string }): Promise<boolean> => {
  if (input.command !== "task" && input.command !== "task:read") return false;
  const json = Boolean(input.flags.json);
  try {
    const projectRoot = path.resolve(input.positionals[0] ?? ".");
    if (input.command === "task:read") {
      const expectedReadRevision = Number(required(input.flags, "expected-read-revision"));
      if (!Number.isSafeInteger(expectedReadRevision) || expectedReadRevision < 0) invalid("--expected-read-revision must be a non-negative integer.");
      const mandatory = Boolean(input.flags["mandatory-next"]);
      const skill = optional(input.flags, "skill");
      const relativePath = optional(input.flags, "path");
      if ((mandatory && (skill !== undefined || relativePath !== undefined)) || (!mandatory && (skill === undefined || relativePath === undefined))) {
        invalid("task:read requires exactly one of --mandatory-next or --skill with --path.");
      }
      const result = await createRuntimeBridgedRouterReader(projectRoot, input.registryRoot).read({
        routerRunId: required(input.flags, "router-run"),
        readRequestId: optional(input.flags, "read-request-id") ?? crypto.randomUUID(),
        expectedReadRevision,
        mode: mandatory ? "mandatory-next" : "optional-file",
        ...(mandatory ? {} : { skillId: skill as string, path: relativePath as string }),
      } as ReadRunSkillFileInput);
      if (json) print(result, true); else console.log(result.content);
      return true;
    }
    const intent = required(input.flags, "intent");
    const storeIntent = Boolean(input.flags["store-intent"]);
    if (storeIntent && (!(await loadRouterConfig(projectRoot)).config.privacy.allowRawIntentPersistence || input.flags["confirm-store-intent"] !== true)) {
      throw new RouterPrepareError("raw-intent-confirmation-required", "Raw intent persistence requires project privacy permission and --confirm-store-intent.");
    }
    const skillInputsPath = optional(input.flags, "skill-inputs");
    const skillInputs = skillInputsPath ? await parseSkillInputs(skillInputsPath, input.registryRoot) : undefined;
    if (skillInputs !== undefined && !input.flags.strict) invalid("--skill-inputs is only available with --strict.");
    const continuationToken = optional(input.flags, "continuation-token");
    const answersPath = optional(input.flags, "answers");
    const capsFlag = input.flags.capabilities;
    const caps = capsFlag === undefined ? [] : (typeof capsFlag === "string" ? capsFlag : invalid("--capabilities requires a comma-separated value.")).split(",").map((s) => s.trim()).filter(Boolean);
    const result = await prepareTask({
      projectRoot, registry: { kind: "bundled", root: input.registryRoot }, prompt: intent, activation: { mode: "direct" },
      targetAgent: optional(input.flags, "target"), capabilities: caps.map((id) => ({ id, source: "host-reported" as const })),
      strict: Boolean(input.flags.strict),
      ...(skillInputs === undefined ? {} : { skillInputs }),
      ...(continuationToken ? { continuationToken } : {}),
      ...(answersPath ? { clarificationAnswers: await parseAnswers(answersPath) } : {}),
      ...(storeIntent ? { rawIntentPersistence: "explicitly-authorized" as const } : {}),
    } satisfies PrepareTaskCoreInput);
    print(result, json, Boolean(input.flags.explain));
    if (result.status in statusExitCode) process.exitCode = statusExitCode[result.status];
  } catch (error) {
    const code = error instanceof TaskCliError || error instanceof RouterPrepareError || error instanceof RouterReaderError ? error.code : "tool-error";
    const output = { ok: false, code, message: error instanceof Error ? error.message : String(error) };
    if (json) console.log(JSON.stringify(output, null, 2)); else console.error(`[${output.code}] ${output.message}`);
    process.exitCode = 1;
  }
  return true;
};

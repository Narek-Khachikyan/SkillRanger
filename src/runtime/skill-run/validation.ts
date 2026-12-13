import { createHash } from "node:crypto";
import type { VerificationReport } from "../types.ts";
import { SkillRunError, type SkillRun, type SkillRunSkill } from "./types.ts";
import { canonicalizeJson } from "../../canonical-json.ts";

const sha256Pattern = /^sha256:[a-f0-9]{64}$/;
export const runIdPattern = /^[a-z0-9][a-z0-9_-]{7,127}$/;
const locales = new Set(["en", "ru", "mixed", "unknown"]);
const states = new Set(["created", "skills-selected", "skills-read", "clarified", "running", "implemented", "verified", "implemented-unverified", "failed", "blocked"]);
const clarStatuses = new Set(["not-required", "pending", "resolved", "declined"]);
const roles = new Set(["primary", "companion"]);
const readSources = new Set(["attested", "content-delivered"]);

export const verificationReportSchemaVersion = "1.0";
export const verificationReportEnums = {
  severity: ["critical", "high", "medium", "low", "info"],
  gate: ["hard", "soft"],
  capabilityStatus: ["ready", "degraded", "unavailable"],
  executionStatus: ["not-started", "running", "implemented", "failed", "blocked"],
  verificationStatus: ["not-run", "passed", "failed", "partial"],
  outcome: ["verified", "implemented-unverified", "failed", "blocked"],
} as const;

export const verificationReportFieldSets = {
  root: {
    required: ["schemaVersion", "domain", "workflowId", "iteration", "capabilityStatus", "executionStatus", "verificationStatus", "outcome", "findings", "gates", "evidence", "residualRisks"],
    optional: ["universalContracts"],
  },
  finding: { required: ["id", "code", "source", "severity", "gate", "message", "evidence", "remediation", "autofixable"], optional: ["affectedSurface"] },
  artifact: { required: ["kind", "description"], optional: ["path"] },
  gates: { required: ["hardPassed", "criticalFindings", "highFindings"], optional: [] },
} as const;

const enumSets = Object.fromEntries(Object.entries(verificationReportEnums).map(([k, v]) => [k, new Set<string>(v)])) as Record<keyof typeof verificationReportEnums, Set<string>>;
export { canonicalizeJson };

export const deriveVerificationReportFile = (report: VerificationReport): { content: string; digest: string } => {
  const content = `${canonicalizeJson(report)}\n`;
  return { content, digest: `sha256:${createHash("sha256").update(content, "utf8").digest("hex")}` };
};

const fail: (message: string) => never = (message) => { throw new SkillRunError("run-integrity", message); };
const check = (cond: boolean, message: string) => { if (!cond) fail(message); };

const makeChecker = (onError: (m: string) => void) => {
  const obj = (v: unknown, p: string): Record<string, unknown> | undefined =>
    typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : (onError(`${p} must be an object.`), undefined);
  const keys = (v: unknown, req: readonly string[], opt: readonly string[], p: string) => {
    const val = obj(v, p);
    if (!val) return undefined;
    const allowed = new Set([...req, ...opt]);
    for (const k of Object.keys(val)) if (!allowed.has(k)) onError(`${p} contains unknown property ${k}.`);
    for (const k of req) if (!Object.hasOwn(val, k)) onError(`${p} is missing required property ${k}.`);
    return val;
  };
  const str = (v: unknown, p: string, nonEmpty = false) =>
    typeof v === "string" && (!nonEmpty || v.length > 0) ? v : (onError(`${p} must be ${nonEmpty ? "a non-empty " : "a "}string.`), undefined);
  const bool = (v: unknown, p: string) => typeof v === "boolean" ? v : (onError(`${p} must be a boolean.`), undefined);
  const int = (v: unknown, p: string) => Number.isInteger(v) && (v as number) >= 0 ? v as number : (onError(`${p} must be a non-negative integer.`), undefined);
  const arr = (v: unknown, p: string) => Array.isArray(v) ? v : (onError(`${p} must be an array.`), undefined);
  const oneOf = (v: unknown, allowed: Set<string>, p: string) => typeof v === "string" && allowed.has(v) ? v : (onError(`${p} has an invalid value.`), undefined);
  const strArr = (v: unknown, p: string, unique = false) => {
    const vals = arr(v, p);
    if (!vals) return undefined;
    const out = vals.map((item, i) => str(item, `${p}[${i}]`));
    if (out.some((item) => item === undefined)) return undefined;
    if (unique && new Set(out).size !== out.length) onError(`${p} must contain unique values.`);
    return out as string[];
  };
  return { obj, keys, str, bool, int, arr, oneOf, strArr };
};

const s = makeChecker(fail);
const dateTime = (input: unknown, p: string): string => {
  const val = s.str(input, p)!;
  const m = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/.exec(val);
  if (!m) fail(`${p} must be a valid date-time.`);
  const [, y, mo, d, h, mi, sec, , oh, om] = m;
  const month = Number(mo), day = Number(d);
  check(month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(Number(y), month, 0)).getUTCDate()
    && Number(h) <= 23 && Number(mi) <= 59 && Number(sec) <= 60 && (oh === undefined || (Number(oh) <= 23 && Number(om) <= 59)), `${p} must be a valid date-time.`);
  return val;
};
const digest = (input: unknown, p: string): string => { const v = s.str(input, p)!; check(sha256Pattern.test(v), `${p} must be a canonical SHA-256 value.`); return v; };

export const collectVerificationReportProblems = (input: unknown): string[] => {
  const problems: string[] = [], c = makeChecker((m) => problems.push(m));
  const root = c.keys(input, verificationReportFieldSets.root.required, verificationReportFieldSets.root.optional, "verification report");
  if (!root) return problems;
  if (root.schemaVersion !== undefined && root.schemaVersion !== verificationReportSchemaVersion) problems.push(`verification report.schemaVersion must be ${verificationReportSchemaVersion}.`);
  for (const f of ["domain", "workflowId"] as const) if (root[f] !== undefined) c.str(root[f], `verification report.${f}`);
  if (root.iteration !== undefined) c.int(root.iteration, "verification report.iteration");
  for (const f of ["capabilityStatus", "executionStatus", "verificationStatus", "outcome"] as const) if (root[f] !== undefined) c.oneOf(root[f], enumSets[f], `verification report.${f}`);
  if (root.findings !== undefined) {
    c.arr(root.findings, "verification report.findings")?.forEach((finding, i) => {
      const p = `verification report.findings[${i}]`, item = c.keys(finding, verificationReportFieldSets.finding.required, verificationReportFieldSets.finding.optional, p);
      if (!item) return;
      for (const f of ["id", "code", "source", "message", "remediation", "affectedSurface"] as const) if (item[f] !== undefined) c.str(item[f], `${p}.${f}`);
      if (item.severity !== undefined) c.oneOf(item.severity, enumSets.severity, `${p}.severity`);
      if (item.gate !== undefined) c.oneOf(item.gate, enumSets.gate, `${p}.gate`);
      if (item.evidence !== undefined) c.strArr(item.evidence, `${p}.evidence`);
      if (item.autofixable !== undefined) c.bool(item.autofixable, `${p}.autofixable`);
    });
  }
  if (root.gates !== undefined) {
    const g = c.keys(root.gates, verificationReportFieldSets.gates.required, verificationReportFieldSets.gates.optional, "verification report.gates");
    if (g) {
      if (g.hardPassed !== undefined) c.bool(g.hardPassed, "verification report.gates.hardPassed");
      if (g.criticalFindings !== undefined) c.int(g.criticalFindings, "verification report.gates.criticalFindings");
      if (g.highFindings !== undefined) c.int(g.highFindings, "verification report.gates.highFindings");
    }
  }
  if (root.evidence !== undefined) {
    c.arr(root.evidence, "verification report.evidence")?.forEach((art, i) => {
      const p = `verification report.evidence[${i}]`, item = c.keys(art, verificationReportFieldSets.artifact.required, verificationReportFieldSets.artifact.optional, p);
      if (item) for (const f of ["kind", "description", "path"] as const) if (item[f] !== undefined) c.str(item[f], `${p}.${f}`);
    });
  }
  if (root.residualRisks !== undefined) c.strArr(root.residualRisks, "verification report.residualRisks");
  if (Object.hasOwn(root, "universalContracts")) {
    const contracts = c.obj(root.universalContracts, "verification report.universalContracts");
    if (contracts) for (const [skillId, section] of Object.entries(contracts)) {
      const fields = c.obj(section, `verification report.universalContracts.${skillId}`);
      if (fields) for (const [field, stmts] of Object.entries(fields)) {
        const fp = `verification report.universalContracts.${skillId}.${field}`;
        if (c.strArr(stmts, fp)?.some((st) => !st.trim())) problems.push(`${fp} must not contain blank statements.`);
      }
    }
  }
  return problems;
};

export const assertValidVerificationReport: (input: unknown) => asserts input is VerificationReport = (input) => {
  const problems = collectVerificationReportProblems(input);
  if (problems.length > 0) throw new SkillRunError("run-integrity", problems.join(" "), { problems });
};

export const validateReportConsistency = (run: Pick<SkillRun, "domain">, report: VerificationReport) => {
  check(report.domain === run.domain, "Verification report domain does not match the skill run domain.");
  check(report.executionStatus === "implemented", "Verification report execution status must be implemented.");
  check(report.gates.criticalFindings === report.findings.filter((f) => f.severity === "critical").length
    && report.gates.highFindings === report.findings.filter((f) => f.severity === "high").length, "Verification report gate counts do not match its findings.");
};

export type UniversalOutputContracts = Record<string, string[]>;
type PolicyCarrier = { policy: { artifacts?: Record<string, unknown> } };

export const missingUniversalContractFields = (run: PolicyCarrier, report: VerificationReport): Array<{ skillId: string; fields: string[] }> => {
  const contracts = (run.policy.artifacts?.coreOutputContracts as UniversalOutputContracts | undefined) ?? {};
  const missing: Array<{ skillId: string; fields: string[] }> = [];
  for (const [skillId, fields] of Object.entries(contracts)) {
    const section = report.universalContracts?.[skillId];
    const absent = fields.filter((f) => { const st = section?.[f]; return !Array.isArray(st) || st.length === 0 || st.some((x) => typeof x !== "string" || !x.trim()); });
    if (absent.length > 0) missing.push({ skillId, fields: absent });
  }
  return missing;
};

const validateSkill = (input: unknown, p: string): SkillRunSkill => {
  const v = s.keys(input, ["skillId", "role", "version", "checksum", "mandatory"], [], p)!;
  s.str(v.skillId, `${p}.skillId`); s.oneOf(v.role, roles, `${p}.role`); s.str(v.version, `${p}.version`); digest(v.checksum, `${p}.checksum`); s.bool(v.mandatory, `${p}.mandatory`);
  return v as SkillRunSkill;
};

const validateQuestions = (input: unknown, p: string) => s.arr(input, p)!.map((q, i) => {
  const qp = `${p}[${i}]`, item = s.keys(q, ["id", "fields", "text", "allowDecline"], [], qp)!;
  s.str(item.id, `${qp}.id`); s.strArr(item.fields, `${qp}.fields`, true); s.str(item.text, `${qp}.text`); s.bool(item.allowDecline, `${qp}.allowDecline`);
  return item;
});

export const assertValidSkillRun: (input: unknown) => asserts input is SkillRun = (input) => {
  const value = s.keys(input, ["schemaVersion", "runId", "domain", "targetAgent", "locale", "state", "revision", "createdAt", "updatedAt", "intent", "policy", "recommendations", "selectedSkills", "skillReads", "clarification", "artifacts"], ["verification"], "skill run")!;
  check(value.schemaVersion === "1.0", "skill run.schemaVersion must be 1.0.");
  const runId = s.str(value.runId, "skill run.runId", true)!, domain = s.str(value.domain, "skill run.domain", true)!;
  check(runIdPattern.test(runId), `Invalid run id: ${runId}`);
  s.str(value.targetAgent, "skill run.targetAgent", true);
  s.oneOf(value.locale, locales, "skill run.locale");
  const state = s.oneOf(value.state, states, "skill run.state")!;
  s.int(value.revision, "skill run.revision");
  dateTime(value.createdAt, "skill run.createdAt"); dateTime(value.updatedAt, "skill run.updatedAt");

  const intent = s.keys(value.intent, ["sha256", "normalizedGoal"], ["raw"], "skill run.intent")!;
  const intentSha = digest(intent.sha256, "skill run.intent.sha256");
  s.str(intent.normalizedGoal, "skill run.intent.normalizedGoal");
  if (Object.hasOwn(intent, "raw")) {
    check(intentSha === `sha256:${createHash("sha256").update(s.str(intent.raw, "skill run.intent.raw")!, "utf8").digest("hex")}`, "Raw intent does not match its SHA-256 digest.");
  }

  const policy = s.keys(value.policy, ["lifecycleRequired", "mandatorySkillIds", "clarification", "verificationRequired"], ["artifacts"], "skill run.policy")!;
  if (Object.hasOwn(policy, "artifacts")) {
    const arts = s.obj(policy.artifacts, "skill run.policy.artifacts")!;
    if (Object.hasOwn(arts, "coreOutputContracts")) {
      for (const [skillId, fields] of Object.entries(s.obj(arts.coreOutputContracts, "skill run.policy.artifacts.coreOutputContracts")!)) {
        const fp = `skill run.policy.artifacts.coreOutputContracts.${skillId}`, vals = s.strArr(fields, fp, true)!;
        check(vals.length > 0, `${fp} must contain at least one field id.`);
        check(!vals.some((f) => !f.trim()), `${fp} must not contain blank field ids.`);
      }
    }
  }
  s.bool(policy.lifecycleRequired, "skill run.policy.lifecycleRequired");
  const mandatoryIds = s.strArr(policy.mandatorySkillIds, "skill run.policy.mandatorySkillIds", true)!;
  s.bool(policy.verificationRequired, "skill run.policy.verificationRequired");
  const policyClar = s.keys(policy.clarification, ["required", "questions"], [], "skill run.policy.clarification")!;
  const clarRequired = s.bool(policyClar.required, "skill run.policy.clarification.required")!;
  const policyQuestions = validateQuestions(policyClar.questions, "skill run.policy.clarification.questions");
  const questionIds = policyQuestions.map((q) => q.id as string);
  check(new Set(questionIds).size === questionIds.length, "Clarification question IDs must be unique.");
  check(!clarRequired || policyQuestions.length > 0, "Required clarification must include questions.");

  const recs = s.arr(value.recommendations, "skill run.recommendations")!.map((sk, i) => validateSkill(sk, `skill run.recommendations[${i}]`));
  const selected = s.arr(value.selectedSkills, "skill run.selectedSkills")!.map((sk, i) => validateSkill(sk, `skill run.selectedSkills[${i}]`));
  check(new Set(selected.map((sk) => sk.skillId)).size === selected.length, "Selected skill IDs must be unique.");
  check(new Set(recs.map((sk) => sk.skillId)).size === recs.length, "Recommended skill IDs must be unique.");
  check(state !== "created" || selected.length === 0, "Created skill runs cannot contain a selected skill snapshot.");
  if (state !== "created") {
    const selMand = selected.filter((sk) => sk.mandatory).map((sk) => sk.skillId);
    check(mandatoryIds.length === selMand.length && mandatoryIds.every((id) => selMand.includes(id)), "Policy mandatory skill IDs must exactly match selected mandatory skills.");
  }

  const reads = s.arr(value.skillReads, "skill run.skillReads")!.map((r, i) => {
    const rp = `skill run.skillReads[${i}]`, item = s.keys(r, ["skillId", "version", "checksum", "recordedAt"], ["source"], rp)!;
    const skillId = s.str(item.skillId, `${rp}.skillId`)!, version = s.str(item.version, `${rp}.version`)!, csum = digest(item.checksum, `${rp}.checksum`);
    dateTime(item.recordedAt, `${rp}.recordedAt`);
    if (item.source !== undefined) s.oneOf(item.source, readSources, `${rp}.source`);
    const sk = selected.find((c) => c.skillId === skillId);
    check(Boolean(sk && sk.version === version && sk.checksum === csum), `${rp} does not match a selected skill snapshot.`);
    return item;
  });
  const readIds = new Set(reads.map((r) => r.skillId));
  check(readIds.size === reads.length, "Skill read IDs must be unique.");
  check(!["skills-read", "clarified", "running", "implemented", "verified", "implemented-unverified", "failed", "blocked"].includes(state)
    || mandatoryIds.every((id) => readIds.has(id)), "Prepared, running, and terminal skill runs require matching reads for every mandatory skill.");

  const clar = s.keys(value.clarification, ["status", "questions", "answers", "declinedFields", "assumptions"], [], "skill run.clarification")!;
  const clarStatus = s.oneOf(clar.status, clarStatuses, "skill run.clarification.status")!;
  check(JSON.stringify(validateQuestions(clar.questions, "skill run.clarification.questions")) === JSON.stringify(policyQuestions), "Run clarification questions must match the policy questions.");
  const answers = s.arr(clar.answers, "skill run.clarification.answers")!.map((a, i) => {
    const ap = `skill run.clarification.answers[${i}]`, item = s.keys(a, ["questionId", "answer"], [], ap)!;
    check(questionIds.includes(s.str(item.questionId, `${ap}.questionId`)!), `${ap} references an unknown question.`);
    check(s.str(item.answer, `${ap}.answer`)!.trim().length > 0, `${ap}.answer must not be blank.`);
    return item;
  });
  check(new Set(answers.map((a) => a.questionId)).size === answers.length, "Clarification answer IDs must be unique.");
  const declinedFields = s.strArr(clar.declinedFields, "skill run.clarification.declinedFields", true)!;
  const assumptions = s.strArr(clar.assumptions, "skill run.clarification.assumptions")!;
  for (const field of declinedFields) {
    const qs = policyQuestions.filter((q) => (q.fields as string[]).includes(field));
    check(qs.length > 0 && qs.every((q) => q.allowDecline === true), `Clarification field ${field} cannot be declined.`);
  }
  check(assumptions.length === declinedFields.length && assumptions.every((a) => a.trim().length > 0), "Each declined field requires one non-empty assumption.");
  const hasRes = answers.length > 0 || declinedFields.length > 0 || assumptions.length > 0;
  if (!clarRequired) {
    check(clarStatus === "not-required", "Optional clarification must have not-required status.");
    check(!hasRes, "Optional clarification cannot contain answer, decline, or assumption records.");
  } else {
    check(clarStatus !== "not-required", "Required clarification cannot have not-required status.");
    const answeredIds = new Set(answers.map((a) => a.questionId)), declined = new Set(declinedFields);
    const resolved = policyQuestions.every((q) => answeredIds.has(q.id as string) || ((q.fields as string[]).length > 0 && (q.fields as string[]).every((f) => declined.has(f))));
    check(clarStatus !== "pending" || !hasRes, "Pending clarification cannot contain resolution records.");
    check(clarStatus !== "resolved" || (declinedFields.length === 0 && resolved), "Resolved clarification requires every question to be answered and no declined fields.");
    check(clarStatus !== "declined" || (declinedFields.length > 0 && resolved), "Declined clarification requires every unanswered question field to be permissibly declined.");
    check(!["clarified", "running", "implemented", "verified", "implemented-unverified", "failed", "blocked"].includes(state) || (clarStatus !== "pending" && resolved),
      "Clarification must be fully resolved before running or reaching a terminal state.");
  }

  s.arr(value.artifacts, "skill run.artifacts")!.forEach((a, i) => {
    const ap = `skill run.artifacts[${i}]`, item = s.keys(a, ["kind", "description"], ["path"], ap)!;
    s.str(item.kind, `${ap}.kind`); s.str(item.description, `${ap}.description`);
    if (Object.hasOwn(item, "path")) s.str(item.path, `${ap}.path`);
  });
  if (Object.hasOwn(value, "verification")) {
    const v = s.keys(value.verification, ["reportPath", "reportSha256", "report"], ["evidenceSnapshots"], "skill run.verification")!;
    s.str(v.reportPath, "skill run.verification.reportPath");
    const reportSha = digest(v.reportSha256, "skill run.verification.reportSha256");
    assertValidVerificationReport(v.report);
    if (v.evidenceSnapshots !== undefined) {
      s.arr(v.evidenceSnapshots, "skill run.verification.evidenceSnapshots")!.forEach((sn, i) => {
        const sp = `skill run.verification.evidenceSnapshots[${i}]`, item = s.keys(sn, ["kind", "path", "description", "byteLength", "sha256"], [], sp)!;
        s.str(item.kind, `${sp}.kind`); s.str(item.path, `${sp}.path`, true); s.str(item.description, `${sp}.description`);
        s.int(item.byteLength, `${sp}.byteLength`); digest(item.sha256, `${sp}.sha256`);
      });
    }
    validateReportConsistency({ domain }, v.report);
    const missing = missingUniversalContractFields({ policy }, v.report);
    check(missing.length === 0, `Persisted verification report is missing required universal output contract fields: ${missing.map(({ skillId, fields }) => `${skillId}:${fields.join(",")}`).join("; ")}.`);
    const { content: fileContent, digest: fileDigest } = deriveVerificationReportFile(v.report);
    const legacyDigest = `sha256:${createHash("sha256").update(fileContent.slice(0, -1), "utf8").digest("hex")}`;
    check(reportSha === legacyDigest || reportSha === fileDigest, "Verification report digest does not match its canonical content.");
    check(state === v.report.outcome, "Skill run state must match its verification outcome.");
    check(v.report.outcome !== "verified" || (v.report.verificationStatus === "passed" && v.report.gates.hardPassed && !v.report.findings.some((f) => f.gate === "hard") && v.report.evidence.length > 0),
      "Persisted verified report has an inconsistent verified claim.");
  } else check(!["verified", "implemented-unverified"].includes(state), "Verified terminal states require an embedded verification report.");
};

import path from "node:path";
import type { VerificationReport } from "../types.ts";
import { SkillRunError, type CreateSkillRunInput, type SkillRun, type SkillRunEvent, type SkillRunSkill, type SkillRunState } from "./types.ts";

const sha256Pattern = /^sha256:[a-f0-9]{64}$/;
const fail: (code: ConstructorParameters<typeof SkillRunError>[0], message: string) => never = (code, message) => { throw new SkillRunError(code, message); };
const assertState = (run: SkillRun, event: SkillRunEvent["type"], allowed: SkillRunState[]) => {
  if (!allowed.includes(run.state)) fail("invalid-transition", `Cannot apply ${event} while skill run is ${run.state}.`);
};
const updated = <T extends Partial<SkillRun>>(run: SkillRun, changes: T): SkillRun => ({ ...run, ...changes, updatedAt: new Date().toISOString() });
const hasValidRead = (run: SkillRun, skillId: string) => {
  const sel = run.selectedSkills.find((s) => s.skillId === skillId);
  return Boolean(sel && run.skillReads.some((r) => r.skillId === skillId && r.version === sel.version && r.checksum === sel.checksum));
};
const mandatorySkillIds = (run: SkillRun) => new Set([...run.policy.mandatorySkillIds, ...run.selectedSkills.filter((s) => s.mandatory).map((s) => s.skillId)]);
const assertMandatorySkillsRead = (run: SkillRun) => {
  if ([...mandatorySkillIds(run)].some((id) => !hasValidRead(run, id))) fail("mandatory-skill-unread", "Every mandatory selected skill must have a valid read record.");
};

export const createSkillRun = (input: CreateSkillRunInput): SkillRun => {
  const now = input.now ?? new Date().toISOString();
  if (!sha256Pattern.test(input.intent.sha256)) fail("run-integrity", "Intent digest must be a canonical SHA-256 value.");
  return {
    schemaVersion: "1.0", runId: input.runId, domain: input.domain, targetAgent: input.targetAgent, locale: input.locale,
    state: "created", revision: 0, createdAt: now, updatedAt: now, intent: input.intent, policy: input.policy,
    recommendations: [], selectedSkills: [], skillReads: [],
    clarification: { status: input.policy.clarification.required ? "pending" : "not-required", questions: input.policy.clarification.questions, answers: [], declinedFields: [], assumptions: [] },
    artifacts: [],
  };
};

export const reduceSkillRun = (run: SkillRun, event: SkillRunEvent): SkillRun => {
  switch (event.type) {
    case "select-skills": {
      assertState(run, event.type, ["created"]);
      const ids = event.skills.map((s) => s.skillId);
      if (new Set(ids).size !== ids.length) fail("run-integrity", "Selected skill IDs must be unique.");
      if (event.skills.some((s) => !sha256Pattern.test(s.checksum))) fail("run-integrity", "Selected skill checksums must be canonical SHA-256 values.");
      if (run.policy.mandatorySkillIds.some((id) => !ids.includes(id))) fail("mandatory-skill-unread", "The selected snapshot omits a mandatory skill.");
      return updated(run, { state: "skills-selected", selectedSkills: [...event.skills] });
    }
    case "record-skill-read": {
      assertState(run, event.type, ["skills-selected", "skills-read"]);
      const sel: SkillRunSkill = run.selectedSkills.find((c) => c.skillId === event.skillId) ?? fail("run-integrity", `Skill ${event.skillId} is not in the selected snapshot.`);
      if (event.checksum !== sel.checksum) fail("stale-skill-checksum", `Read checksum for ${event.skillId} does not match the selected snapshot.`);
      const existing = run.skillReads.find((r) => r.skillId === event.skillId);
      if (existing && (existing.version !== sel.version || existing.checksum !== event.checksum)) fail("stale-skill-checksum", `Read record for ${event.skillId} conflicts with the selected snapshot.`);
      const src = event.source ?? "attested";
      const skillReads = existing
        ? run.skillReads.map((r) => r.skillId === event.skillId ? { ...r, source: r.source === "content-delivered" || src === "content-delivered" ? "content-delivered" as const : "attested" as const } : r)
        : [...run.skillReads, { skillId: sel.skillId, version: sel.version, checksum: event.checksum, recordedAt: new Date().toISOString(), source: src }];
      const cand = { ...run, skillReads };
      return updated(run, { state: [...mandatorySkillIds(cand)].every((id) => hasValidRead(cand, id)) ? "skills-read" : "skills-selected", skillReads });
    }
    case "resolve-clarification": {
      assertState(run, event.type, ["skills-read"]);
      if (!run.policy.clarification.required) fail("invalid-transition", "Clarification is not required for this run.");
      const answerByQ = new Map<string, string>(), qIds = new Set(run.clarification.questions.map((q) => q.id));
      for (const a of event.answers) {
        if (!qIds.has(a.questionId) || !a.answer.trim()) fail("run-integrity", `Clarification answer references an unknown question or is empty: ${a.questionId}.`);
        const prev = answerByQ.get(a.questionId);
        if (prev !== undefined && prev !== a.answer) fail("run-integrity", `Clarification question ${a.questionId} has conflicting answers.`);
        answerByQ.set(a.questionId, a.answer);
      }
      if (new Set(event.declinedFields).size !== event.declinedFields.length) fail("run-integrity", "Declined clarification fields must be unique.");
      for (const field of event.declinedFields) {
        const qs = run.clarification.questions.filter((q) => q.fields.includes(field));
        if (qs.length === 0 || qs.some((q) => !q.allowDecline)) fail("clarification-required", `Clarification field ${field} cannot be declined.`);
      }
      if (event.assumptions.length !== event.declinedFields.length || event.assumptions.some((a) => !a.trim())) {
        fail("clarification-required", "Each declined field requires exactly one non-empty explicit assumption.");
      }
      const declined = new Set(event.declinedFields);
      if (run.clarification.questions.some((q) => !answerByQ.has(q.id) && !q.fields.every((f) => declined.has(f)))) fail("clarification-required", "Required clarification remains unresolved.");
      return updated(run, {
        state: "clarified",
        clarification: { ...run.clarification, status: event.declinedFields.length > 0 ? "declined" : "resolved", answers: [...event.answers], declinedFields: [...event.declinedFields], assumptions: [...event.assumptions] },
      });
    }
    case "start-execution": {
      assertState(run, event.type, ["skills-read", "clarified"]);
      if (run.state === "skills-read" && run.clarification.status === "pending") fail("clarification-required", "Required clarification must be resolved before execution.");
      const canStart = (run.state === "skills-read" && run.clarification.status === "not-required")
        || (run.state === "clarified" && (run.clarification.status === "resolved"
          || (run.clarification.status === "declined" && run.clarification.assumptions.length === run.clarification.declinedFields.length)));
      if (!canStart) fail("clarification-required", "Clarification decision does not permit execution.");
      assertMandatorySkillsRead(run);
      return updated(run, { state: "running" });
    }
    case "complete-execution":
      assertState(run, event.type, ["running"]);
      return updated(run, { state: event.status, artifacts: [...run.artifacts, ...event.artifacts] });
    case "record-verification": {
      assertState(run, event.type, ["implemented"]);
      assertMandatorySkillsRead(run);
      const r: VerificationReport = event.report;
      if (r.schemaVersion !== "1.0" || !r.domain || !r.workflowId || !Number.isInteger(r.iteration) || !Array.isArray(r.findings) || !r.gates || !Array.isArray(r.evidence) || !Array.isArray(r.residualRisks)) {
        fail("run-integrity", "Verification report is incomplete.");
      }
      if (!sha256Pattern.test(event.reportSha256)) fail("run-integrity", "Verification report digest must be a canonical SHA-256 value.");
      if (r.outcome === "verified") {
        if (r.verificationStatus !== "passed" || !r.gates.hardPassed || r.findings.some((f) => f.gate === "hard")
          || r.evidence.length === 0 || !event.evidenceSnapshots?.length || event.evidenceSnapshots.length !== r.evidence.length) {
          fail("verification-blocked", "Verified outcome requires passed gates and readable project-contained evidence.");
        }
        if ([...mandatorySkillIds(run)].some((id) => !run.skillReads.some((rd) => rd.skillId === id && rd.source === "content-delivered"))) {
          fail("verification-blocked", "Verified outcome requires mandatory skill content delivered by the SkillRanger router.");
        }
        event.evidenceSnapshots.forEach((s, i) => {
          const ev = r.evidence[i];
          if (s.kind !== ev.kind || s.path !== ev.path || s.description !== ev.description || path.isAbsolute(s.path)
            || s.path.split(/[\\/]/u).includes("..") || !Number.isInteger(s.byteLength) || s.byteLength < 0 || !sha256Pattern.test(s.sha256)) {
            fail("verification-blocked", "Verified outcome requires readable project-contained evidence.");
          }
        });
      }
      return updated(run, {
        state: r.outcome,
        verification: { reportPath: event.reportPath, reportSha256: event.reportSha256, report: r, ...(event.evidenceSnapshots === undefined ? {} : { evidenceSnapshots: event.evidenceSnapshots }) },
      });
    }
  }
};

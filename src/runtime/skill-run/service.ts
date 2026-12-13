import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { VerificationReport } from "../types.ts";
import { createSkillRun, reduceSkillRun } from "./reducer.ts";
import { ContainedFileReadError, readContainedFile } from "../strict/contained-file.ts";
import { SkillRunError, type SkillRun, type SkillRunArtifact, type SkillRunPolicyDecision, type SkillRunSkill, type SkillRunLocale, type VerifiedEvidenceSnapshot } from "./types.ts";
import type { SkillRunStore } from "./store.ts";
import { validateVerificationReportForRun } from "./verification.ts";
import { deriveVerificationReportFile } from "./validation.ts";

export type StartSkillRunInput = {
  runId: string; domain: string; targetAgent: string; locale: SkillRunLocale;
  rawIntent: string; normalizedGoal: string; storeRawIntent?: boolean;
  policy: SkillRunPolicyDecision; selectedSkills: SkillRunSkill[]; now?: string;
};

export const startSkillRun = async (store: SkillRunStore, input: StartSkillRunInput) => {
  const created = createSkillRun({
    runId: input.runId, domain: input.domain, targetAgent: input.targetAgent, locale: input.locale, policy: input.policy,
    intent: { sha256: `sha256:${createHash("sha256").update(input.rawIntent, "utf8").digest("hex")}`, normalizedGoal: input.normalizedGoal, ...(input.storeRawIntent ? { raw: input.rawIntent } : {}) },
    ...(input.now === undefined ? {} : { now: input.now }),
  });
  await store.create(created);
  return store.update(created.runId, (run) => reduceSkillRun(run, { type: "select-skills", skills: input.selectedSkills }));
};

export const recordSkillRead = (store: SkillRunStore, runId: string, input: { skillId: string; checksum: string }) =>
  store.update(runId, (run) => reduceSkillRun(run, { type: "record-skill-read", ...input }));
export const recordSkillContentDelivered = (store: SkillRunStore, runId: string, input: { skillId: string; checksum: string }) =>
  store.update(runId, (run) => reduceSkillRun(run, { type: "record-skill-read", ...input, source: "content-delivered" }));
export const resolveSkillRunClarifications = (
  store: SkillRunStore, runId: string, input: { answers: Array<{ questionId: string; answer: string }>; declinedFields: string[]; assumptions: string[] },
) => store.update(runId, (run) => reduceSkillRun(run, { type: "resolve-clarification", ...input }));
export const startSkillRunExecution = (store: SkillRunStore, runId: string) =>
  store.update(runId, (run) => reduceSkillRun(run, { type: "start-execution" }));

export type SkillRunNotice = "verification-required-unrecorded";
export const skillRunNoticeText: Record<SkillRunNotice, string> = {
  "verification-required-unrecorded":
    "VERIFICATION-REQUIRED-UNRECORDED: this run's policy requires verification and none is recorded. Record it now with verify_skill_run using any allowed outcome (including implemented-unverified). A run closed without recorded verification is incomplete and must be reported as such; name outcomes only from the persisted run via inspect_skill_run.",
};

export const verificationNoticeFor = (run: SkillRun): SkillRunNotice | undefined =>
  run.state === "implemented" && run.policy.verificationRequired && run.verification === undefined ? "verification-required-unrecorded" : undefined;

export const completeSkillRun = async (
  store: SkillRunStore, runId: string, input: { status: "implemented" | "failed" | "blocked"; artifacts: SkillRunArtifact[] },
): Promise<{ run: SkillRun; notices: SkillRunNotice[] }> => {
  const run = await store.update(runId, (cur) => reduceSkillRun(cur, { type: "complete-execution", ...input }));
  const notice = verificationNoticeFor(run);
  return { run, notices: notice === undefined ? [] : [notice] };
};

const isErrno = (e: unknown, code: string): e is NodeJS.ErrnoException => e instanceof Error && "code" in e && e.code === code;

const resolveReportWriteTarget = async (projectRoot: string, reportPath: string): Promise<string> => {
  const root = path.resolve(projectRoot);
  if (!reportPath?.trim()) throw new SkillRunError("verification-blocked", "reportPath must be a non-empty project-contained path.");
  const target = path.resolve(path.isAbsolute(reportPath) ? reportPath : path.join(root, reportPath));
  const rel = path.relative(root, target);
  if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new SkillRunError("verification-blocked", "reportPath must stay inside the project root.");
  }
  let cur = root;
  for (const seg of path.relative(root, path.dirname(target)).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    const meta = await lstat(cur).catch((e: unknown) => { if (isErrno(e, "ENOENT")) return undefined; throw e; });
    if (meta?.isSymbolicLink() || (meta && !meta.isDirectory())) {
      throw new SkillRunError("verification-blocked", "reportPath passes through a symbolic link or a non-directory.");
    }
  }
  return target;
};

const writeAtomicFile = async (target: string, content: string) => {
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temp, target);
  } finally {
    await unlink(temp).catch((e: unknown) => { if (!isErrno(e, "ENOENT")) throw e; });
  }
};

export const verifySkillRun = (
  store: SkillRunStore, runId: string, input: { reportPath: string; report: VerificationReport },
) => store.update(runId, async (run) => {
  if (run.state !== "implemented") throw new SkillRunError("invalid-transition", `Cannot apply record-verification while skill run is ${run.state}.`);
  const projectRoot = path.resolve(store.projectRoot);
  const reportTarget = await resolveReportWriteTarget(projectRoot, input.reportPath);
  try {
    const report = validateVerificationReportForRun(run, input.report);
    let evidenceSnapshots: VerifiedEvidenceSnapshot[] | undefined;
    if (report.outcome === "verified") {
      if (report.evidence.length === 0 || report.evidence.some(({ path: p }) => !p || path.isAbsolute(p))) {
        throw new SkillRunError("verification-blocked", "Verified outcome requires readable project-contained evidence.");
      }
      try {
        evidenceSnapshots = await Promise.all(report.evidence.map(async (ev) => {
          const relPath = ev.path as string, target = path.resolve(projectRoot, relPath), rel = path.relative(projectRoot, target);
          if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error("outside project root");
          const { bytes } = await readContainedFile({ projectRoot, target, phase: "verification" });
          return {
            kind: ev.kind, path: relPath.split(path.sep).join("/"), description: ev.description,
            byteLength: bytes.byteLength, sha256: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
          };
        }));
      } catch (e) {
        if (e instanceof SkillRunError) throw e;
        if (e instanceof ContainedFileReadError || e instanceof Error) throw new SkillRunError("verification-blocked", "Verified outcome requires readable project-contained evidence.");
        throw e;
      }
    }
    const { content, digest } = deriveVerificationReportFile(report);
    await writeAtomicFile(reportTarget, content);
    return reduceSkillRun(run, { type: "record-verification", reportPath: input.reportPath, reportSha256: digest, report, evidenceSnapshots });
  } catch (e) {
    if (e instanceof SkillRunError && e.code === "verification-blocked") {
      await writeAtomicFile(reportTarget, `${JSON.stringify({ schemaVersion: "verification-blocked/1.0", runId, blockedAt: new Date().toISOString(), userMessage: e.message }, null, 2)}\n`).catch(() => undefined);
    }
    throw e;
  }
});

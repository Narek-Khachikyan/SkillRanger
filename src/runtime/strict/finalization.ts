import { StrictSkillRunError, type SkillRunV2 } from "./types.ts";

export const describeBlockedSkills = (run: SkillRunV2) => run.skillLedgers
  .filter((l) => l.outcome === "blocked")
  .map((l) => {
    const unmetPrerequisites = l.applicability?.unmetPrerequisites ?? [];
    return {
      skillId: l.skillId,
      reason: unmetPrerequisites.length > 0 ? "unmet-prerequisites" as const : "hard-gates-failed" as const,
      failedHardGates: (l.verificationReports.at(-1)?.gateResults ?? [])
        .filter((g) => !g.passed && g.level === "hard").map((g) => g.gateId),
      unmetPrerequisites,
    };
  });

export const assertFinalizedVerified = (run: SkillRunV2): SkillRunV2 => {
  if (run.state === "verified") return run;
  throw new StrictSkillRunError("run-blocked", `Skill run ${run.runId} finalized as ${run.state}, not verified.`, {
    runId: run.runId, state: run.state, blockedSkills: describeBlockedSkills(run),
    userMessage: "SkillRanger run is blocked; no verified result was produced.",
  });
};

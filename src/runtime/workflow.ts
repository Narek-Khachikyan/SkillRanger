import type { WorkflowBranchContext, WorkflowDefinition } from "./types.ts";

const matches = (
  when: NonNullable<WorkflowDefinition["branches"]>[number]["cases"][number]["when"],
  ctx: WorkflowBranchContext,
) => when.criticOutcome === ctx.criticOutcome
  && (when.profiles === undefined || when.profiles.includes(ctx.profile))
  && (when.repairFindings === undefined || (when.repairFindings === "zero" ? ctx.repairFindingCount === 0 : ctx.repairFindingCount > 0));

export const resolveWorkflowStepIds = (workflow: WorkflowDefinition, context: WorkflowBranchContext): string[] => {
  if (!Number.isInteger(context.repairFindingCount) || context.repairFindingCount < 0) {
    throw new Error("repairFindingCount must be a non-negative integer");
  }
  const ids = workflow.steps.map((s) => s.id);
  const selected = new Set<string>(), branchOwned = new Set<string>(), terminal = new Set<string>();
  for (const branch of workflow.branches ?? []) {
    if (!ids.includes(branch.afterStepId) || !ids.includes(branch.convergeAt)) {
      throw new Error(`Workflow branch ${branch.id} references a missing boundary step`);
    }
    branch.cases.flatMap((c) => c.stepIds).forEach((id) => branchOwned.add(id));
    const matching = branch.cases.filter((c) => matches(c.when, context));
    if (matching.length !== 1) throw new Error(`Workflow branch ${branch.id} must resolve exactly one case`);
    for (const id of matching[0].stepIds) {
      if (!ids.includes(id)) throw new Error(`Workflow branch ${branch.id} references missing step ${id}`);
      selected.add(id);
      if (matching[0].terminal) terminal.add(id);
    }
  }
  const resolved: string[] = [];
  for (const id of ids) {
    if (branchOwned.has(id) && !selected.has(id)) continue;
    resolved.push(id);
    if (terminal.has(id)) break;
  }
  return resolved;
};

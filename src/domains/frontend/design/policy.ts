import type { VerificationFinding } from "../../../runtime/types.ts";
import type { DesignCapabilityConstraints, DesignCapabilityProfile, DesignChangeMode, DesignExecutionPolicy } from "./policy-types.ts";
import type { DesignDirection } from "./types.ts";
import { loadDesignRuleLibrarySync } from "./library.ts";
import { defaultDiversificationCount } from "./identity-fingerprint.ts";
import { makeFinding } from "./validate-utils.ts";

const compositionRank = { preserve: 0, "recipe-layouts": 1, free: 2 } as const;
const primitiveRank = { "existing-only": 0, "local-variants": 1, "new-primitives": 2 } as const;
const strategyRank = { "verified-patterns-only": 0, "patterns-preferred": 1, free: 2 } as const;

const strictest = <T extends string>(a: T, b: T, rank: Record<T, number>) => (rank[a] <= rank[b] ? a : b);

const configuredCapability: Record<DesignCapabilityProfile, DesignCapabilityConstraints> = {
  constrained: { id: "configured-constrained", maxVariants: 1, maxCompositionFreedom: "preserve", maxPrimitiveFreedom: "existing-only", implementationStrategy: "verified-patterns-only" },
  standard: { id: "configured-standard", maxVariants: 2, maxCompositionFreedom: "recipe-layouts", maxPrimitiveFreedom: "local-variants", implementationStrategy: "patterns-preferred" },
  advanced: { id: "configured-advanced", maxVariants: 3, maxCompositionFreedom: "free", maxPrimitiveFreedom: "new-primitives", implementationStrategy: "free" },
};

export const resolveDesignExecutionPolicy = (input: {
  mode: DesignChangeMode;
  profile?: DesignCapabilityProfile;
  capability?: DesignCapabilityConstraints;
  rankedRecipeIds: string[];
  requiredStates?: string[];
  diversificationCount?: number;
}): DesignExecutionPolicy => {
  if (input.rankedRecipeIds.length === 0) throw new Error("policy resolution requires at least one ranked recipe");
  const profile = input.profile ?? input.capability?.profile ?? "constrained";
  const downgradeReasons: string[] = [];
  let effectiveMode = input.mode;
  if (profile === "constrained" && (input.mode === "explore" || input.mode === "reimagine")) {
    effectiveMode = "refine";
    downgradeReasons.push(`${input.mode} requires more freedom than constrained allows`);
  } else if (profile === "standard" && input.mode === "reimagine") {
    effectiveMode = "explore";
    downgradeReasons.push("reimagine requires advanced capability");
  }

  const profileLimit: 1 | 2 | 3 = effectiveMode === "repair" || effectiveMode === "refine" ? 1 : profile === "constrained" ? 1 : 3;
  const capability = input.capability ?? (input.profile ? configuredCapability[profile] : { ...configuredCapability.constrained, id: "unknown-constrained-default" });
  const allowedByCap = capability.allowedRecipeIds?.filter((id) => input.rankedRecipeIds.includes(id));
  if (capability.allowedRecipeIds !== undefined && allowedByCap?.length === 0) {
    throw new Error("capability allowedRecipeIds do not include any ranked recipe");
  }
  const variantLimit = Math.min(profileLimit, configuredCapability[profile].maxVariants, capability.maxVariants) as 1 | 2 | 3;
  const cfg = configuredCapability[profile];

  return {
    schemaVersion: "1.0",
    requestedMode: input.mode,
    effectiveMode,
    profile,
    capabilityClassId: capability.id,
    downgradeReasons,
    variantLimit,
    recipeSelection: variantLimit === 1 ? "top-only" : profile === "advanced" ? "open-with-evidence" : "ranked-set",
    allowedRecipeIds: (allowedByCap ?? input.rankedRecipeIds).slice(0, variantLimit),
    freedoms: {
      composition: strictest(cfg.maxCompositionFreedom, capability.maxCompositionFreedom, compositionRank),
      visualLanguage: profile === "constrained" ? "preserve" : profile === "standard" ? "rule-bound" : "free",
      primitives: strictest(cfg.maxPrimitiveFreedom, capability.maxPrimitiveFreedom, primitiveRank),
      tokens: profile === "constrained" ? "existing-only" : profile === "standard" ? "role-library" : "new-role-system",
      motion: profile === "constrained" ? "preserve" : profile === "standard" ? "bounded" : "free",
    },
    implementationStrategy: strictest(cfg.implementationStrategy, capability.implementationStrategy, strategyRank),
    requiredRuleFamilies: ["typography", "layout", "responsive", "color", "state", "signature-move"],
    structuredDirectionRequired: true,
    independentCriticRequired: true,
    repairRequired: true,
    maxRepairIterations: 3,
    requiredViewports: [390, 768, 1440],
    requiredStates: [...new Set(input.requiredStates ?? [])],
    diversificationCount: Number.isInteger(input.diversificationCount) && input.diversificationCount! >= 1
      ? input.diversificationCount! : defaultDiversificationCount,
  };
};

const policyFinding = (code: string, message: string, evidence: string[], remediation: string) =>
  makeFinding("frontend.design-policy", code, "high", "hard", message, remediation, evidence);

export const validateImplementationPrerequisites = (input: {
  policy: DesignExecutionPolicy;
  directions: DesignDirection[];
  selectedRuleIds: string[];
  implementationKind: string;
}): VerificationFinding[] => {
  const findings: VerificationFinding[] = [];
  if (input.directions.length !== input.policy.variantLimit) {
    findings.push(policyFinding("structured-direction-missing", `Expected ${input.policy.variantLimit} structured design direction(s), received ${input.directions.length}.`, input.directions.map((d) => d.recipeId), "Create one structured direction for every allowed variant."));
  }
  const disallowed = input.directions.map((d) => d.recipeId).filter((id) => !input.policy.allowedRecipeIds.includes(id));
  if (disallowed.length > 0) {
    findings.push(policyFinding("disallowed-recipe-selection", "A structured direction uses a recipe outside the resolved policy.", disallowed, "Select directions only from policy.allowedRecipeIds."));
  }
  const reqCount = input.policy.requiredRuleFamilies.length;
  const selectedRules = loadDesignRuleLibrarySync().rules.filter((r) => input.selectedRuleIds.includes(r.id));
  const selectedFamilies = new Set(selectedRules.map(({ family }) => family));
  const complete = input.selectedRuleIds.length === reqCount && new Set(input.selectedRuleIds).size === reqCount
    && selectedRules.length === reqCount && input.policy.requiredRuleFamilies.every((f) => selectedFamilies.has(f));
  if (input.policy.implementationStrategy === "verified-patterns-only") {
    if (!complete) findings.push(policyFinding("verified-pattern-selection-missing", "Verified-patterns-only implementation requires one selected rule from every required family.", input.selectedRuleIds, "Select six unique verified rules covering typography, layout, responsive, color, state, and signature-move."));
    if (input.implementationKind === "arbitrary-jsx-css") findings.push(policyFinding("implementation-strategy-violation", "Arbitrary JSX/CSS is not allowed under the verified-patterns-only strategy.", [input.implementationKind], "Implement with the selected verified patterns."));
  }
  return findings;
};

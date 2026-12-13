export type JsonObject = Record<string, unknown>;

export type McpToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export type McpToolEffect =
  | "read-only"
  | "exact-install-plan"
  | "run-state-write"
  | "run-state-and-contained-write"
  | "command-and-artifact-write";

export type McpToolEffectMetadata = {
  annotations: McpToolAnnotations;
  _meta: {
    "skillranger/effect": McpToolEffect;
    "skillranger/confirmation": "none" | "host-managed" | "required";
  };
};

export type McpToolDefinition = McpToolEffectMetadata & {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonObject;
  outputSchema?: JsonObject;
};

const effect = (
  name: McpToolEffect,
  confirmation: "none" | "host-managed" | "required",
  readOnlyHint = false,
  destructiveHint = false,
  idempotentHint = false,
  openWorldHint = false,
): McpToolEffectMetadata => ({
  annotations: { readOnlyHint, destructiveHint, idempotentHint, openWorldHint },
  _meta: { "skillranger/effect": name, "skillranger/confirmation": confirmation },
});

export const mcpToolEffects = {
  readOnly: effect("read-only", "none", true, false, true, false),
  exactInstallPlan: effect("exact-install-plan", "required", false, true, false, false),
  runStateWrite: effect("run-state-write", "host-managed"),
  runStateAndContainedWrite: effect("run-state-and-contained-write", "host-managed"),
  commandAndArtifactWrite: effect("command-and-artifact-write", "required", false, true, false, true),
} as const satisfies Record<string, McpToolEffectMetadata>;

export type McpToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent: unknown;
  isError: boolean;
};

export type McpToolErrorCode =
  | "audit-blocked" | "capture-failed" | "confirmation-required" | "clarification-required"
  | "critic-required" | "invalid-arguments" | "invalid-transition" | "mandatory-skill-unread"
  | "repair-scope-violation" | "run-blocked" | "run-integrity" | "run-not-found"
  | "skill-not-found" | "stale-skill-checksum" | "stale-plan" | "unsupported-target"
  | "unknown-tool" | "verification-blocked" | "strict-contract-missing" | "strict-skill-not-installed"
  | "skill-content-unread" | "step-out-of-order" | "evidence-missing" | "unknown-rule-id"
  | "artifact-integrity" | "hard-gate-failed" | "repair-limit" | "semantic-hint-invalid"
  | "run-not-finalizable" | "catalog-integrity" | "catalog-cursor-invalid" | "catalog-digest-mismatch"
  | "catalog-page-limit-invalid" | "catalog-page-limit-too-small" | "catalog-receipt-invalid"
  | "routing-proposal-invalid";

export class McpToolError extends Error {
  code: McpToolErrorCode;
  details?: JsonObject;
  constructor(code: McpToolErrorCode, message: string, details?: JsonObject) {
    super(message);
    this.name = "McpToolError";
    this.code = code;
    this.details = details;
  }
}

export type McpToolHandler = (args: JsonObject) => Promise<McpToolResult>;

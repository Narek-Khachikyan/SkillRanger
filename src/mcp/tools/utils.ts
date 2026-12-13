import path from "node:path";
import { defaultRegistryRoot } from "../../paths.ts";
import { routerContext } from "../router-context.ts";
import type { InstallScope } from "../../types.ts";
import { McpToolError, type JsonObject, type McpToolDefinition, type McpToolEffectMetadata, type McpToolErrorCode, type McpToolResult } from "./types.ts";

export const asString = (value: unknown, fallback: string) => (typeof value === "string" && value.trim() !== "" ? value : fallback);
export const optionalString = (value: unknown) => (typeof value === "string" && value.trim() !== "" ? value : undefined);

export const requireString = (value: unknown, name: string) => {
  if (typeof value !== "string" || value.trim() === "") throw new McpToolError("invalid-arguments", `${name} must be a non-empty string.`, { argument: name });
  return value;
};

export const requireStringArray = (value: unknown, name: string) => {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new McpToolError("invalid-arguments", `${name} must be an array of strings.`, { argument: name });
  }
  return value;
};

export const requireObject = (value: unknown, name: string): JsonObject => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new McpToolError("invalid-arguments", `${name} must be an object.`, { argument: name });
  return value as JsonObject;
};

export const optionalInt = (value: unknown, name: string, min: number, label: string): number | undefined => {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= min) return value;
  throw new McpToolError("invalid-arguments", `${name} must be a ${label}.`, { argument: name });
};

export const asInstallScope = (value: unknown): InstallScope => {
  const scope = asString(value, "repo");
  if (scope !== "repo" && scope !== "user") throw new McpToolError("invalid-arguments", "scope must be repo or user.", { argument: "scope" });
  return scope;
};

const toolResult = (value: unknown, isError: boolean): McpToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
  isError,
});

export const jsonToolResult = (value: unknown): McpToolResult => toolResult(value, false);
export const errorToolResult = (value: unknown): McpToolResult => toolResult(value, true);

export const codedErrorToolResult = (code: McpToolErrorCode, message: string, details: JsonObject = {}) =>
  errorToolResult({ ok: false, code, message, ...details, ...(Object.keys(details).length === 0 ? {} : { details }) });

export const withToolErrors = async (operation: () => Promise<McpToolResult>): Promise<McpToolResult> => {
  try { return await operation(); }
  catch (error) {
    if (error instanceof McpToolError) return codedErrorToolResult(error.code, error.message, error.details);
    if (error instanceof Error && error.message.startsWith("Unsupported target agent")) return codedErrorToolResult("unsupported-target", error.message);
    throw error;
  }
};

export const sameStrings = (left: string[], right: string[]) => left.length === right.length && left.every((item, i) => item === right[i]);

export const projectRootProperty = {
  type: "string",
  description: "Project root to inspect. Defaults to the fixed MCP project root (SKILLRANGER_PROJECT_ROOT or startup working directory).",
};
export const registryRootProperty = {
  type: "string",
  description: "Local skill registry root. Defaults to the registry bundled with the SkillRanger package.",
};

export const resolveProjectRoot = (value: unknown) => typeof value === "string" && value.trim() !== "" ? path.resolve(value) : routerContext().projectRoot;
export const resolveRegistryRoot = (value: unknown) => typeof value === "string" && value.trim() !== "" ? path.resolve(value) : defaultRegistryRoot;

export const digestSchema = { type: "string", pattern: "^sha256:[a-f0-9]{64}$" };
export const str = (description?: string, extra?: JsonObject): JsonObject => ({ type: "string", ...(description ? { description } : {}), ...extra });
export const nonEmptyStr = (extra?: JsonObject): JsonObject => ({ type: "string", minLength: 1, ...extra });
export const strArr = (extra?: JsonObject): JsonObject => ({ type: "array", items: { type: "string" }, ...extra });
export const nonEmptyStrArr = (extra?: JsonObject): JsonObject => ({ type: "array", items: { type: "string", minLength: 1 }, ...extra });

export const openObj = (properties: JsonObject, required?: readonly string[], extra?: JsonObject): JsonObject => ({
  type: "object",
  ...(required ? { required: [...required] } : {}),
  properties,
  ...extra,
});
export const strictObj = (properties: JsonObject, required?: readonly string[], extra?: JsonObject): JsonObject => ({
  ...openObj(properties, required, extra),
  additionalProperties: false,
});

export const toolDef = (
  effect: McpToolEffectMetadata,
  name: string,
  title: string,
  description: string,
  inputSchema: JsonObject,
  outputSchema?: JsonObject,
): McpToolDefinition => ({ ...effect, name, title, description, inputSchema, ...(outputSchema ? { outputSchema } : {}) });

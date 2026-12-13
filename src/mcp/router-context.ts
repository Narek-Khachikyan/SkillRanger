import { realpathSync, statSync } from "node:fs";
import { defaultRegistryRoot } from "../paths.ts";

let configuredRoot: string | undefined;

const canonicalDirectory = (value: string, label: string) => {
  let canonical: string;
  try { canonical = realpathSync(value); }
  catch { throw new Error(`${label} cannot be canonicalized.`); }
  if (!statSync(canonical, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${label} must be a directory.`);
  return canonical;
};

export const initializeRouterContext = () => {
  configuredRoot = canonicalDirectory(process.env.SKILLRANGER_PROJECT_ROOT?.trim() || process.cwd(), "MCP project root");
  return { projectRoot: configuredRoot, registryRoot: defaultRegistryRoot };
};

export const routerContext = () => ({
  projectRoot: configuredRoot ?? initializeRouterContext().projectRoot,
  registryRoot: defaultRegistryRoot,
});

export const assertRouterProjectRoot = (value: string) => {
  const candidate = canonicalDirectory(value, "Project root");
  if (candidate !== routerContext().projectRoot) throw new Error("Project root is not authorized for this MCP server.");
  return candidate;
};

export const routerDisplayRoot = ".";

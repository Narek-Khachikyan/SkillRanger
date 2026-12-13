import { createHash } from "node:crypto";
import { canonicalizeJson } from "../canonical-json.ts";
import { isCanonicalId } from "../router/canonical.ts";
import type { RouterConfig } from "./types.ts";

export class RouterConfigError extends Error {
  readonly code = "router-config-invalid";
  constructor(message: string) { super(message); this.name = "RouterConfigError"; }
}

const rootKeys = ["schemaVersion", "defaultTargetAgent", "router", "privacy"] as const;
const intBounds: Record<string, [number, number]> = {
  maxEnvironmentSkills: [0, 16], maxTaskCompanions: [0, 16], maxVerificationSkills: [0, 16],
  maxAgentContextSkills: [0, 4], maxCoreSkills: [0, 4], maxTotalSelectedSkills: [1, 32],
  maxInstructionBytes: [1, 10_000_000], maxAdditionalReadBytes: [0, 10_000_000],
  maxSingleFileBytes: [1, 10_000_000], maxIntentBytes: [1, 1_000_000],
};
const routerKeys = ["enabled", "strictByDefault", "maxSelectedRisk", ...Object.keys(intBounds)];

const record = (v: unknown, at: string): Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw new RouterConfigError(`${at} must be an object.`);
  return v as Record<string, unknown>;
};
const exactKeys = (v: Record<string, unknown>, keys: readonly string[], at: string) => {
  const allowed = new Set(keys);
  const unknown = Object.keys(v).find((k) => !allowed.has(k));
  if (unknown) throw new RouterConfigError(`${at} contains unknown property ${unknown}.`);
  const missing = keys.find((k) => !Object.hasOwn(v, k));
  if (missing) throw new RouterConfigError(`${at} is missing required property ${missing}.`);
};
const reqBool = (v: unknown, at: string) => {
  if (typeof v !== "boolean") throw new RouterConfigError(`${at} must be a boolean.`);
};

export const validateRouterConfig = (input: unknown): RouterConfig => {
  const value = record(input, "router config");
  exactKeys(value, rootKeys, "router config");
  if (value.schemaVersion !== "router-config/1.0") throw new RouterConfigError("router config.schemaVersion must be router-config/1.0.");
  if (typeof value.defaultTargetAgent !== "string" || !isCanonicalId(value.defaultTargetAgent)) {
    throw new RouterConfigError("router config.defaultTargetAgent must be a canonical agent ID.");
  }
  const router = record(value.router, "router config.router");
  exactKeys(router, routerKeys, "router config.router");
  reqBool(router.enabled, "router config.router.enabled");
  reqBool(router.strictByDefault, "router config.router.strictByDefault");
  if (router.maxSelectedRisk !== "low" && router.maxSelectedRisk !== "medium") {
    throw new RouterConfigError("router config.router.maxSelectedRisk must be low or medium.");
  }
  for (const [k, [min, max]] of Object.entries(intBounds)) {
    const n = router[k];
    if (!Number.isInteger(n) || (n as number) < min || (n as number) > max) {
      throw new RouterConfigError(`router config.router.${k} must be an integer from ${min} to ${max}.`);
    }
  }
  const privacy = record(value.privacy, "router config.privacy");
  exactKeys(privacy, ["allowRawIntentPersistence"], "router config.privacy");
  reqBool(privacy.allowRawIntentPersistence, "router config.privacy.allowRawIntentPersistence");
  return structuredClone(value) as RouterConfig;
};

export const canonicalRouterConfig = (config: RouterConfig) => JSON.stringify(canonicalizeJson(config));
export const routerConfigDigest = (config: RouterConfig) => `sha256:${createHash("sha256").update(canonicalRouterConfig(config), "utf8").digest("hex")}`;

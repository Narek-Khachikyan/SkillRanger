import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { RunFileLock, type RunFileLockHooks } from "../runtime/run-lock.ts";
import { routingModeValues, type RouterJournalEntry, type RouterRun, type RoutingMode } from "./types.ts";
import { isCanonicalId } from "./canonical.ts";
import { canonicalizeJson, routerRecordDigest as sharedRouterRecordDigest } from "../canonical-json.ts";

const routeIdPattern = /^route_[a-z0-9_-]{7,127}$/;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const dateTimePattern = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})$/;
const datePattern = /^\d{4}-\d{2}-\d{2}$/;
const maxJournalEntries = 128;
const maxRouterDirectoryEntries = 4096;
const identityKeyBytes = 32;
const digest = sharedRouterRecordDigest;

type Check = (value: unknown, at: string) => void;

const isErrno = (e: unknown, code: string): e is NodeJS.ErrnoException => e instanceof Error && "code" in e && e.code === code;
const fail = (message: string, code: RouterStoreErrorCode = "run-integrity"): never => { throw new RouterStoreError(code, message); };
const safeRelativePath = (v: string) => !path.isAbsolute(v) && v.replace(/\\/g, "/").split("/").every((s) => s && s !== "." && s !== "..");
const unlinkIfExists = (target: string) => unlink(target).catch((e: unknown) => { if (!isErrno(e, "ENOENT")) throw e; });
const isValidKeyStat = (s: { isFile(): boolean; size: number; mode: number }) =>
  s.isFile() && s.size === identityKeyBytes && (process.platform === "win32" || (s.mode & 0o077) === 0);

const asObj = (v: unknown, at: string): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : fail(`${at} must be an object.`);

const keys = (v: unknown, req: string[], opt: string[], at: string) => {
  const r = asObj(v, at);
  const allowed = new Set([...req, ...opt]);
  const unknown = Object.keys(r).find((k) => !allowed.has(k));
  if (unknown) fail(`${at} contains unknown property ${unknown}.`);
  const missing = req.find((k) => !Object.hasOwn(r, k));
  if (missing) fail(`${at} is missing required property ${missing}.`);
  return r;
};

const s = (nonEmpty = false): Check => (v, at) => { if (typeof v !== "string" || (nonEmpty && !v.length)) fail(`${at} must be ${nonEmpty ? "a non-empty " : "a "}string.`); };
const str = s(false);
const neStr = s(true);
const bool: Check = (v, at) => { if (typeof v !== "boolean") fail(`${at} must be a boolean.`); };
const int: Check = (v, at) => { if (!Number.isSafeInteger(v) || (v as number) < 0) fail(`${at} must be a non-negative integer.`); };
const unit: Check = (v, at) => { if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > 1) fail(`${at} must be between 0 and 1.`); };
const eq = (expected: string): Check => (v, at) => { if (v !== expected) fail(`${at} is invalid.`); };
const re = (pattern: RegExp, msg: (at: string) => string): Check => (v, at) => { if (typeof v !== "string" || !pattern.test(v)) fail(msg(at)); };
const enm = (values: readonly string[]): Check => {
  const set = new Set(values);
  return (v, at) => { if (typeof v !== "string" || !set.has(v)) fail(`${at} has an invalid value.`); };
};
const arr = (item: Check, max?: number): Check => (v, at) => {
  if (!Array.isArray(v)) return fail(`${at} must be an array.`);
  if (max !== undefined && v.length > max) fail(`${at} must contain at most ${max} items.`);
  v.forEach((x, i) => item(x, `${at}[${i}]`));
};
const strArr = arr(str);
const canonId: Check = (v, at) => { neStr(v, at); if (!isCanonicalId(v as string)) fail(`${at} is not canonical.`); };
const uniqueCanonArr = (min: number, max: number, suffix = "contains an invalid canonical ID."): Check => (v, at) => {
  if (!Array.isArray(v)) return fail(`${at} must be an array.`);
  const vals = v.map((x, i) => { str(x, `${at}[${i}]`); return x as string; });
  if (new Set(vals).size !== vals.length) fail(`${at} must contain unique values.`);
  if (vals.length < min || vals.length > max || vals.some((id) => !isCanonicalId(id))) fail(`${at} ${suffix}`);
};
const digestVal = re(digestPattern, (at) => `${at} must be a canonical SHA-256 value.`);
const dateTimeVal: Check = (v, at) => { if (typeof v !== "string" || !dateTimePattern.test(v) || Number.isNaN(Date.parse(v))) fail(`${at} must be a valid date-time.`); };
const dateVal: Check = (v, at) => {
  if (typeof v !== "string") return fail(`${at} must be a string.`);
  const [y, m, d] = v.split("-").map(Number);
  const maxDay = m >= 1 && m <= 12 ? new Date(Date.UTC(y, m, 0)).getUTCDate() : 0;
  if (!datePattern.test(v) || !Number.isInteger(y) || d < 1 || d > maxDay) fail(`${at} must be a valid date.`);
};
const obj = (req: Record<string, Check>, opt: Record<string, Check> = {}): Check => (v, at) => {
  const r = keys(v, Object.keys(req), Object.keys(opt), at);
  for (const [k, fn] of Object.entries(req)) fn(r[k], `${at}.${k}`);
  for (const [k, fn] of Object.entries(opt)) if (r[k] !== undefined) fn(r[k], `${at}.${k}`);
};

const checkEvidence = obj({
  source: enm(["prompt", "fingerprint", "registry", "config"]),
  kind: enm(["action", "artifact", "technology", "quality", "domain", "constraint", "acceptance"]),
  id: neStr,
});
const checkDomain = obj({ id: neStr, confidence: unit, role: enm(["primary", "supporting"]), available: bool, reasons: strArr, evidence: arr(checkEvidence) });
const checkInterp = uniqueCanonArr(0, 32);
const checkProposal = obj({
  schemaVersion: eq("routing-proposal/1.0"),
  catalogDigest: digestVal,
  proposalDigest: digestVal,
  interpretation: obj({ domains: checkInterp, actions: checkInterp, artifactTypes: checkInterp, intentTags: checkInterp, technologyTags: checkInterp, qualityGoals: checkInterp }),
  nominations: arr(obj({ skillId: canonId, role: enm(["primary", "companion", "verification"]), confidence: unit, evidenceDigest: digestVal }), 16),
  rejections: arr(obj({ reasonCode: neStr }, { skillId: canonId }), 16),
}, { ambiguity: obj({ primarySkillIds: uniqueCanonArr(2, 3, "is invalid.") }) });
const checkTaskProfile = obj({
  schemaVersion: eq("task-profile/1.0"), normalizedGoal: str, locale: enm(["en", "ru", "mixed", "unknown"]),
  actions: strArr, artifactTypes: strArr, technologies: strArr, constraints: strArr, qualityGoals: strArr, acceptanceCriteria: strArr,
  domains: arr(checkDomain),
  subtasks: arr(obj({ id: neStr, normalizedGoal: str, actions: strArr, artifactTypes: strArr, candidateDomainIds: strArr })),
  evidence: arr(checkEvidence),
});
const checkSelection = obj({
  skillId: neStr, displayName: neStr, role: enm(["environment", "primary", "companion", "verification", "agent-context"]),
  domains: strArr, version: neStr, packageChecksum: digestVal, score: unit,
  source: enm(["installed", "bundled-registry", "test-fixture-registry"]), reasons: strArr,
  verificationStatus: enm(["ready", "guidance-only", "not-required"]),
});
const checkLocator: Check = (v, at) => {
  const loc = asObj(v, at);
  if (loc.kind === "installed") {
    keys(loc, ["kind", "targetAgent", "installedPath"], [], at);
    neStr(loc.targetAgent, `${at}.targetAgent`);
    neStr(loc.installedPath, `${at}.installedPath`);
    if (!safeRelativePath(loc.installedPath as string)) fail(`${at}.installedPath must be a safe project-relative path.`);
  } else {
    obj({ kind: enm(["bundled-registry", "test-fixture-registry"]), skillId: neStr })(loc, at);
  }
};
const checkSource = obj({
  skillId: neStr, source: enm(["installed", "bundled-registry", "test-fixture-registry"]), version: neStr,
  packageChecksum: digestVal, auditDigest: digestVal, rootIdentity: digestVal, locator: checkLocator,
  files: arr(obj({ path: neStr, checksum: digestVal, bytes: int, mimeType: enm(["text/markdown", "text/plain", "application/json"]), mandatory: bool })),
});
const checkReceipt = obj({
  readRequestId: neStr, expectedReadRevision: int, resultingReadRevision: int, mode: enm(["mandatory-next", "optional-file"]),
  skillId: neStr, path: neStr, fileChecksum: digestVal, offset: int, bytes: int, chunkChecksum: digestVal, deliveredAt: dateTimeVal,
});
const checkRouterRun = obj({
  schemaVersion: eq("router-run/1.0"), routerRunId: re(routeIdPattern, (at) => `${at} is invalid.`),
  revision: int, readRevision: int, state: enm(["prepared", "reading", "ready", "failed"]),
  createdAt: dateTimeVal, updatedAt: dateTimeVal, projectIdentity: digestVal, taskProfile: checkTaskProfile,
  routing: obj({
    targetAgent: neStr, domains: arr(checkDomain), deterministicKey: digestVal, routerAlgorithmVersion: neStr,
    routingDate: dateVal, fingerprintDigest: digestVal, registryDigest: digestVal, configDigest: digestVal,
  }, { routingProposal: checkProposal, mode: enm(routingModeValues) }),
  selections: obj({ environment: arr(checkSelection), primary: checkSelection, companions: arr(checkSelection), verification: arr(checkSelection), agentContext: arr(checkSelection) }),
  sourceInventory: arr(checkSource), readLedger: arr(checkReceipt),
  runtime: obj({ kind: enm(["lifecycle-v1", "strict-v2"]), runId: neStr }),
}, { failure: obj({ code: enm(["run-integrity", "source-unavailable", "recovery-required"]), reasonCode: neStr }) });

export function assertValidRouterRun(value: unknown): asserts value is RouterRun { checkRouterRun(value, "routerRun"); }

const inferRouterRunMode = (r: { mode?: unknown; routingProposal?: unknown }): RoutingMode =>
  r.mode !== undefined ? r.mode as RoutingMode : r.routingProposal !== undefined ? "model-assisted" : "limited-deterministic-fallback";
const normalizeRouterRunMode = (run: RouterRun): RouterRun =>
  run.routing.mode !== undefined ? run : { ...run, routing: { ...run.routing, mode: inferRouterRunMode(run.routing) } };
const stripInferredRouterRunMode = (original: RouterRun, next: RouterRun): RouterRun => {
  if (original.routing.mode !== undefined || next.routing.mode === undefined) return next;
  if (next.routing.mode !== inferRouterRunMode({ ...next.routing, mode: undefined })) return next;
  const routing = { ...next.routing };
  delete (routing as { mode?: RoutingMode }).mode;
  return { ...next, routing };
};

export type RouterStoreErrorCode = "run-not-found" | "run-integrity" | "identity-integrity" | "recovery-required";
export class RouterStoreError extends Error {
  readonly code: RouterStoreErrorCode;
  constructor(code: RouterStoreErrorCode, message: string) { super(message); this.name = "RouterStoreError"; this.code = code; }
}
export type RouterRuntimeStore = {
  read(runId: string): Promise<unknown | undefined>;
  create(runId: string, value: unknown): Promise<void>;
  replace?(runId: string, value: unknown): Promise<void>;
};
type JournalPayload = RouterJournalEntry & { routerRun: RouterRun; runtimePayload?: unknown };
export type RouterStoreOptions = { hooks?: RunFileLockHooks; runtime?: RouterRuntimeStore; maxJournalEntries?: number; lockTimeoutMs?: number; staleLockMs?: number };
export type JournaledCreateInput = { routerRun: RouterRun; runtimePayload: unknown; runtime: RouterRuntimeStore };
export type JournaledUpdateInput = { routerRun: RouterRun; runtime: RouterRuntimeStore; runtimePayload: unknown; applyRuntime: () => Promise<void> };
export type RouterRuntimeUpdate = { runtime: RouterRuntimeStore; runtimePayload: unknown; applyRuntime: () => Promise<void> };
export type RouterRecoveryResult = { recovered: string[]; inspected: number };

const makeJournal = (intendedTransition: JournalPayload["intendedTransition"], routerRun: RouterRun, runtimePayload: unknown): JournalPayload => ({
  schemaVersion: "router-journal/1.0", operationId: `op_${randomUUID()}`, routerRunId: routerRun.routerRunId,
  runtimeRunId: routerRun.runtime.runId, payloadDigest: digest({ routerRun, runtimePayload }),
  intendedTransition, createdAt: new Date().toISOString(), routerRun, runtimePayload,
});

export class RouterStore {
  private readonly input: RouterStoreOptions;
  private readonly lock: RunFileLock;
  private readonly projectRootInput: string;
  private canonicalRoot?: string;
  private identityKey?: Buffer;
  private prepared = false;
  private preparing?: Promise<void>;

  constructor(projectRoot: string, input: RouterStoreOptions = {}) {
    this.projectRootInput = projectRoot;
    this.input = input;
    this.lock = new RunFileLock({
      lockPath: (runId) => this.runPath(runId).replace(/\.json$/, ".lock"),
      error: (msg) => new RouterStoreError("run-integrity", msg),
      hooks: input.hooks, lockTimeoutMs: input.lockTimeoutMs, staleLockMs: input.staleLockMs,
    });
  }

  private async root(): Promise<string> {
    if (this.canonicalRoot) return this.canonicalRoot;
    try { this.canonicalRoot = await realpath(this.projectRootInput); } catch { fail("Project root cannot be canonicalized.", "identity-integrity"); }
    const meta = await lstat(this.canonicalRoot!).catch(() => undefined);
    if (!meta?.isDirectory() || meta.isSymbolicLink()) fail("Project root must be a canonical directory.", "identity-integrity");
    return this.canonicalRoot!;
  }

  private skillRangerPath() { return path.join(this.canonicalRoot ?? path.resolve(this.projectRootInput), ".skillranger"); }
  private routerDirectory() { return path.join(this.skillRangerPath(), "runs", "router"); }
  private journalPath(runId: string) { return path.join(this.routerDirectory(), `${runId}.journal.json`); }
  private runPath(runId: string) {
    if (!routeIdPattern.test(runId)) fail(`Invalid router run id: ${runId}`);
    return path.join(this.routerDirectory(), `${runId}.json`);
  }

  private async withLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const lock = await this.lock.acquire(runId);
    try { return await fn(); } finally { await this.lock.release(lock); }
  }

  private async ensureDirectory(target: string) {
    const root = await this.root();
    const rel = path.relative(root, target);
    if (rel.startsWith("..") || path.isAbsolute(rel)) fail("Router storage path escapes project root.");
    let cur = root;
    for (const seg of rel.split(path.sep).filter(Boolean)) {
      cur = path.join(cur, seg);
      const meta = await lstat(cur).catch((e: unknown) => isErrno(e, "ENOENT") ? undefined : Promise.reject(e));
      if (meta?.isSymbolicLink()) fail(`Router storage path contains a symbolic link: ${cur}`);
      if (meta && !meta.isDirectory()) fail(`Router storage path is not a directory: ${cur}`);
      if (!meta) await mkdir(cur, { mode: 0o700 });
      const verified = await lstat(cur);
      if (verified.isSymbolicLink() || !verified.isDirectory()) fail(`Router storage path changed during creation: ${cur}`);
    }
  }

  private async listRouterDirectory() {
    const entries: string[] = [];
    let dir;
    try { dir = await opendir(this.routerDirectory()); } catch (e) {
      if (isErrno(e, "ENOENT")) return entries;
      fail("Router directory cannot be scanned securely.", "recovery-required");
    }
    try {
      for await (const entry of dir!) {
        entries.push(entry.name);
        if (entries.length > maxRouterDirectoryEntries) fail(`Router directory exceeds ${maxRouterDirectoryEntries} entries.`, "recovery-required");
      }
    } finally { await dir!.close().catch(() => undefined); }
    return entries.sort();
  }

  private async readJsonFile(target: string, label: string): Promise<unknown> {
    const meta = await lstat(target).catch((e: unknown) => fail(isErrno(e, "ENOENT") ? `${label} not found.` : `${label} cannot be inspected.`, isErrno(e, "ENOENT") ? "run-not-found" : "run-integrity"));
    if (meta.isSymbolicLink() || !meta.isFile()) fail(`${label} must be a regular file.`);
    let handle;
    let source: string;
    try {
      handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (!(await handle.stat()).isFile()) fail(`${label} must be a regular file.`);
      source = await handle.readFile("utf8");
    } catch (e) {
      if (e instanceof RouterStoreError) throw e;
      return fail(`${label} cannot be read securely.`);
    } finally { await handle?.close(); }
    try { return JSON.parse(source); } catch { return fail(`${label} is not valid JSON.`); }
  }

  private async writeAtomic(target: string, source: string, mode = 0o600) {
    await this.ensureDirectory(path.dirname(target));
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmp, source, { encoding: "utf8", flag: "wx", mode });
      await this.ensureDirectory(path.dirname(target));
      const meta = await lstat(tmp);
      if (meta.isSymbolicLink() || !meta.isFile()) fail("Atomic router temporary file changed before commit.");
      await rename(tmp, target);
    } finally { await unlinkIfExists(tmp); }
  }

  private async ensureIdentityKey(): Promise<Buffer> {
    await this.ensureDirectory(this.skillRangerPath());
    const target = path.join(this.skillRangerPath(), "identity.key");
    let source: Buffer;
    try {
      const meta = await lstat(target);
      if (meta.isSymbolicLink() || !isValidKeyStat(meta)) fail("Router identity key is malformed or not owner-only.", "identity-integrity");
      let h;
      try {
        h = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        if (!isValidKeyStat(await h.stat())) fail("Router identity key changed or permissions are unsafe.", "identity-integrity");
        source = await h.readFile();
      } finally { await h?.close(); }
    } catch (e) {
      if (e instanceof RouterStoreError) throw e;
      if (!isErrno(e, "ENOENT")) fail("Router identity key cannot be read safely.", "identity-integrity");
      source = randomBytes(identityKeyBytes);
      let h;
      try {
        h = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
        await h.writeFile(source);
      } catch (we) {
        if (isErrno(we, "EEXIST")) return this.ensureIdentityKey();
        fail("Router identity key cannot be created safely.", "identity-integrity");
      } finally { await h?.close(); }
    }
    if (source.byteLength !== identityKeyBytes) fail("Router identity key has an invalid length.", "identity-integrity");
    if (this.identityKey && !this.identityKey.equals(source)) fail("Router identity key mutated during this process.", "identity-integrity");
    return this.identityKey = Buffer.from(source);
  }

  private async calculatedProjectIdentity() {
    const root = await this.root();
    return `sha256:${createHmac("sha256", await this.ensureIdentityKey()).update(root, "utf8").digest("hex")}`;
  }

  private async assertStoredIdentity() {
    const expected = await this.calculatedProjectIdentity();
    for (const entry of (await this.listRouterDirectory()).filter((n) => n.endsWith(".json") && !n.endsWith(".journal.json"))) {
      const id = entry.slice(0, -5);
      if (!routeIdPattern.test(id)) fail(`Malformed router record filename: ${entry}`);
      if ((await this.readRunUnlocked(id)).projectIdentity !== expected) fail("Router identity key does not match persisted run records.", "identity-integrity");
    }
  }

  private async assertRunIdentity(run: RouterRun) {
    if (run.projectIdentity !== await this.calculatedProjectIdentity()) fail("Router run project identity does not match the project identity key.", "identity-integrity");
  }

  private async ensurePrepared() {
    if (this.prepared) { await this.ensureIdentityKey(); await this.assertStoredIdentity(); await this.recoverInternal(); return; }
    this.preparing ??= (async () => {
      await this.root(); await this.ensureIdentityKey(); await this.ensureDirectory(this.routerDirectory());
      await this.recoverInternal(); this.prepared = true;
    })();
    try { await this.preparing; } finally { this.preparing = undefined; }
  }

  private async readRunUnlocked(runId: string): Promise<RouterRun> {
    const parsed = await this.readJsonFile(this.runPath(runId), `Router run ${runId}`);
    assertValidRouterRun(parsed);
    if (parsed.routerRunId !== runId) fail("Persisted router run ID does not match its file name.");
    return parsed;
  }

  private async writeRunUnlocked(run: RouterRun, createOnly = false) {
    assertValidRouterRun(run);
    const target = this.runPath(run.routerRunId);
    if (createOnly && await lstat(target).catch((e: unknown) => isErrno(e, "ENOENT") ? undefined : Promise.reject(e))) {
      fail(`Router run already exists: ${run.routerRunId}`);
    }
    await this.writeAtomic(target, `${JSON.stringify(run, null, 2)}\n`);
  }

  private async readJournal(runId: string): Promise<JournalPayload> {
    const parsed = await this.readJsonFile(this.journalPath(runId), `Router journal ${runId}`);
    const r = keys(parsed, ["schemaVersion", "operationId", "routerRunId", "runtimeRunId", "payloadDigest", "intendedTransition", "createdAt", "routerRun"], ["runtimePayload"], "routerJournal");
    if (r.schemaVersion !== "router-journal/1.0") fail("Router journal schema version is invalid.");
    neStr(r.operationId, "routerJournal.operationId");
    if (r.routerRunId !== runId) fail("Router journal ID does not match its file name.");
    neStr(r.runtimeRunId, "routerJournal.runtimeRunId");
    digestVal(r.payloadDigest, "routerJournal.payloadDigest");
    enm(["create-runtime-and-router", "record-read"])(r.intendedTransition, "routerJournal.intendedTransition");
    dateTimeVal(r.createdAt, "routerJournal.createdAt");
    assertValidRouterRun(r.routerRun);
    if (r.routerRun.routerRunId !== runId) fail("Router journal payload ID does not match its file name.");
    const payload = { routerRun: r.routerRun, ...(Object.hasOwn(r, "runtimePayload") ? { runtimePayload: r.runtimePayload } : {}) };
    if (r.payloadDigest !== digest(payload)) fail("Router journal payload digest mismatch.");
    return r as unknown as JournalPayload;
  }

  private async recoverJournal(record: JournalPayload) {
    const runtime = this.input.runtime;
    const isCreate = record.intendedTransition === "create-runtime-and-router";
    if (!runtime || !Object.hasOwn(record, "runtimePayload")) fail(`Runtime adapter is required to recover a ${isCreate ? "cross-store" : "read"} journal.`, "recovery-required");
    let rt = await runtime!.read(record.runtimeRunId);
    if (isCreate) {
      if (rt === undefined) await runtime!.create(record.runtimeRunId, record.runtimePayload);
      else if (digest(rt) !== digest(record.runtimePayload)) fail("Existing runtime record does not match the journal payload.");
    } else {
      if (rt === undefined) fail("Runtime read bridge target is unavailable.", "recovery-required");
      if (digest(rt) !== digest(record.runtimePayload)) {
        if (!runtime!.replace) fail("Runtime read bridge was not committed before interruption.", "recovery-required");
        await runtime!.replace!(record.runtimeRunId, record.runtimePayload);
        rt = await runtime!.read(record.runtimeRunId);
        if (rt === undefined || digest(rt) !== digest(record.runtimePayload)) fail("Runtime read bridge recovery did not persist the expected payload.", "recovery-required");
      }
    }
    await this.withLock(record.routerRunId, async () => {
      let existing: RouterRun | undefined;
      try { existing = await this.readRunUnlocked(record.routerRunId); } catch (e) { if (!(e instanceof RouterStoreError) || e.code !== "run-not-found") throw e; }
      if (!existing) { await this.writeRunUnlocked(record.routerRun, true); return; }
      if (digest(existing) !== digest(record.routerRun)) {
        if (isCreate || existing.revision + 1 !== record.routerRun.revision) fail("Existing router record does not match the journal payload.");
        await this.writeRunUnlocked(record.routerRun);
      }
    });
    await unlinkIfExists(this.journalPath(record.routerRunId));
  }

  private async recoverInternal(): Promise<RouterRecoveryResult> {
    const journals = (await this.listRouterDirectory()).filter((e) => e.endsWith(".journal.json")).sort();
    const limit = this.input.maxJournalEntries ?? maxJournalEntries;
    if (journals.length > limit) fail(`Router journal directory exceeds the bounded limit of ${limit} entries.`, "recovery-required");
    const recovered: string[] = [];
    for (const entry of journals) {
      if (!/^route_[a-z0-9_-]{7,127}\.journal\.json$/.test(entry)) fail(`Malformed router journal filename: ${entry}`);
      const runId = entry.slice(0, -13);
      const record = await this.readJournal(runId);
      if (record.routerRun.projectIdentity !== await this.projectIdentity()) fail("Router journal identity does not match the project identity key.", "identity-integrity");
      await this.recoverJournal(record);
      recovered.push(runId);
    }
    return { recovered, inspected: journals.length };
  }

  async recover(): Promise<RouterRecoveryResult> {
    await this.root(); await this.ensureIdentityKey(); await this.ensureDirectory(this.routerDirectory());
    return this.recoverInternal();
  }

  async projectIdentity(): Promise<string> {
    const id = await this.calculatedProjectIdentity();
    await this.ensureDirectory(this.routerDirectory());
    await this.assertStoredIdentity();
    return id;
  }

  async create(run: RouterRun): Promise<RouterRun> {
    await this.ensurePrepared(); assertValidRouterRun(run); await this.assertRunIdentity(run);
    if (run.revision !== 0 || run.readRevision !== 0) fail("A new router run must start at revision 0.");
    return this.withLock(run.routerRunId, async () => { await this.writeRunUnlocked(run, true); return structuredClone(run); });
  }

  async read(runId: string): Promise<RouterRun> {
    await this.ensurePrepared();
    return structuredClone(normalizeRouterRunMode(await this.readRunUnlocked(runId)));
  }

  async update(runId: string, apply: (run: RouterRun) => RouterRun | Promise<RouterRun>): Promise<RouterRun> {
    await this.ensurePrepared();
    return this.withLock(runId, async () => {
      const original = await this.readRunUnlocked(runId);
      const current = normalizeRouterRunMode(original);
      const reduced = await apply(structuredClone(current));
      if (reduced.routerRunId !== runId) fail("A router update cannot change the run ID.");
      const next = { ...reduced, revision: current.revision + 1 };
      assertValidRouterRun(next);
      await this.writeRunUnlocked(stripInferredRouterRunMode(original, next));
      return structuredClone(next);
    });
  }

  async journaledCreate(input: JournaledCreateInput): Promise<RouterRun> {
    await this.ensurePrepared(); assertValidRouterRun(input.routerRun); await this.assertRunIdentity(input.routerRun);
    if (input.routerRun.revision !== 0 || input.routerRun.readRevision !== 0) fail("A journaled router run must start at revision 0.");
    const journal = makeJournal("create-runtime-and-router", input.routerRun, input.runtimePayload);
    return this.withLock(input.routerRun.routerRunId, async () => {
      const jPath = this.journalPath(input.routerRun.routerRunId);
      await this.writeAtomic(jPath, `${JSON.stringify(journal, null, 2)}\n`);
      const rt = await input.runtime.read(input.routerRun.runtime.runId);
      if (rt === undefined) await input.runtime.create(input.routerRun.runtime.runId, input.runtimePayload);
      else if (digest(rt) !== digest(input.runtimePayload)) fail("Existing runtime record does not match the journal payload.");
      await this.writeRunUnlocked(input.routerRun, true);
      await unlink(jPath);
      return structuredClone(input.routerRun);
    });
  }

  async journaledUpdate(input: JournaledUpdateInput): Promise<RouterRun> {
    await this.ensurePrepared(); assertValidRouterRun(input.routerRun); await this.assertRunIdentity(input.routerRun);
    return this.withLock(input.routerRun.routerRunId, async () => {
      const current = await this.readRunUnlocked(input.routerRun.routerRunId);
      if (input.routerRun.revision !== current.revision + 1) fail("A journaled router update must advance the current revision exactly once.");
      const candidate = stripInferredRouterRunMode(current, input.routerRun);
      const jPath = this.journalPath(candidate.routerRunId);
      await this.writeAtomic(jPath, `${JSON.stringify(makeJournal("record-read", candidate, input.runtimePayload), null, 2)}\n`);
      try { await input.applyRuntime(); } catch (e) {
        const rt = await input.runtime.read(candidate.runtime.runId).catch(() => undefined);
        if (rt === undefined || digest(rt) !== digest(input.runtimePayload)) { await unlink(jPath).catch(() => undefined); throw e; }
      }
      const rt = await input.runtime.read(candidate.runtime.runId);
      if (rt === undefined || digest(rt) !== digest(input.runtimePayload)) { await unlink(jPath).catch(() => undefined); fail("Runtime read bridge did not persist the expected payload."); }
      await this.writeRunUnlocked(candidate);
      await unlink(jPath);
      return structuredClone(normalizeRouterRunMode(candidate));
    });
  }

  async prune(keepRunIds: Iterable<string> = []): Promise<string[]> {
    await this.ensurePrepared();
    const keep = new Set(keepRunIds);
    const removed: string[] = [];
    for (const entry of (await this.listRouterDirectory()).filter((n) => n.endsWith(".json") && routeIdPattern.test(n.slice(0, -5)))) {
      const runId = entry.slice(0, -5);
      if (keep.has(runId)) continue;
      const target = path.join(this.routerDirectory(), entry);
      const meta = await lstat(target);
      if (meta.isSymbolicLink() || !meta.isFile()) fail(`Malformed router run record: ${entry}`);
      await unlink(target);
      removed.push(runId);
    }
    return removed.sort();
  }
}

export { canonicalizeJson, digest as routerRecordDigest, identityKeyBytes, maxJournalEntries, routeIdPattern };

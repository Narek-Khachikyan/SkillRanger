import { createHash } from "node:crypto";
import { lstat, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import { ContainedFileReadError, readContainedFile } from "../runtime/strict/contained-file.ts";
import type { PreparedSkillSource, ReadRunSkillFileInput, ReadRunSkillFileResult, RouterReadReceipt, RouterRun, SkillSourceSnapshot } from "./types.ts";
import { RouterStore, type RouterRuntimeUpdate } from "./store.ts";

const digestPattern = /^sha256:[a-f0-9]{64}$/;
const safePathPattern = /^[^/\\]+(?:\/[^/\\]+)*$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const blockedSegments = new Set(["node_modules", ".git", ".env", ".ssh"]);
const allowedDirectories = new Set(["references", "scripts", "assets"]);
const allowedExtensions = new Map<string, SkillSourceSnapshot["files"][number]["mimeType"]>([
  [".md", "text/markdown"], [".txt", "text/plain"], [".json", "application/json"],
  [".sh", "text/plain"], [".js", "text/plain"], [".mjs", "text/plain"], [".cjs", "text/plain"], [".ts", "text/plain"], [".py", "text/plain"],
]);
const defaultChunkBytes = 16_384, defaultSingleFileBytes = 256_000, defaultAdditionalReadBytes = 80_000;
const defaultMaxSourceFiles = 4096, defaultMaxSourceDepth = 32;

const isErrno = (e: unknown, code: string): e is NodeJS.ErrnoException => e instanceof Error && "code" in e && e.code === code;
const digestBytes = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const digestText = (v: string) => digestBytes(Buffer.from(v, "utf8"));
const fail = (code: RouterReaderErrorCode, msg: string): never => { throw new RouterReaderError(code, msg); };
const assertDigest = (v: string, label: string) => { if (!digestPattern.test(v)) fail("run-integrity", `${label} is not a canonical SHA-256 digest.`); };

const normalizeRelativePath = (v: string, label: string) => {
  if (typeof v !== "string" || !v || path.isAbsolute(v) || v.includes("\\") || !safePathPattern.test(v)) fail("skill-path-blocked", `${label} must be a safe relative inventory path.`);
  if (v.split("/").some((s) => !s || s === "." || s === ".." || s.startsWith(".") || blockedSegments.has(s))) fail("skill-path-blocked", `${label} contains a blocked path segment.`);
  return v;
};

const fileMimeType = (rel: string) => rel === "SKILL.md" ? "text/markdown" as const : allowedExtensions.get(path.posix.extname(rel).toLowerCase());
const isAllowedInventoryPath = (rel: string) => rel === "SKILL.md" || (allowedDirectories.has(rel.split("/")[0] ?? "") && fileMimeType(rel) !== undefined);
const isTextUtf8 = (bytes: Uint8Array) => {
  try { return Buffer.from(new TextDecoder("utf-8", { fatal: true }).decode(bytes), "utf8").equals(Buffer.from(bytes)); } catch { return false; }
};
const isInside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

const assertNoSymlinkComponents = async (root: string, target: string, code: RouterReaderErrorCode = "skill-source-unavailable") => {
  if (!isInside(root, target)) fail("skill-path-blocked", "Source path escapes its source root.");
  let cur = root;
  for (const seg of path.relative(root, target).split(path.sep)) {
    cur = path.join(cur, seg);
    const meta = await lstat(cur).catch((e: unknown) => isErrno(e, "ENOENT") ? fail("skill-file-not-found", `Source path does not exist: ${seg}`) : Promise.reject(e));
    if (meta.isSymbolicLink()) fail(code, "Source path contains a symbolic link.");
  }
};

const canonicalSourceRoot = async (sourceRoot: string) => {
  const meta = await lstat(sourceRoot).catch(() => undefined);
  if (!meta || meta.isSymbolicLink() || !meta.isDirectory()) fail("skill-source-unavailable", "Skill source root must be a real directory.");
  const canonical = await realpath(sourceRoot).catch(() => fail("skill-source-unavailable", "Skill source root cannot be canonicalized."));
  const verified = await lstat(canonical).catch(() => undefined);
  if (!verified?.isDirectory() || verified.isSymbolicLink()) fail("skill-source-unavailable", "Skill source root must be a real directory.");
  return canonical;
};

const containedSourceRoot = async (baseRoot: string, sourceRoot: string) => {
  const base = await realpath(baseRoot).catch(() => fail("skill-source-unavailable", "Authorized source root cannot be canonicalized."));
  const source = await canonicalSourceRoot(sourceRoot);
  if (!isInside(base, source)) fail("skill-path-blocked", "Skill source must stay inside its authorized root.");
  await assertNoSymlinkComponents(base, source);
  return source;
};

const walkFiles = async (
  root: string, current = root,
  state = { files: 0, maxFiles: defaultMaxSourceFiles, maxDepth: defaultMaxSourceDepth }, depth = 0,
): Promise<string[]> => {
  if (depth > state.maxDepth) fail("skill-source-unavailable", "Skill source exceeds the directory depth limit.");
  const before = await lstat(current).catch(() => undefined);
  if (!before || !before.isDirectory() || before.isSymbolicLink()) return fail("skill-source-unavailable", "Skill source directory is unavailable or symbolic.");
  const canonical = await realpath(current).catch(() => undefined);
  if (!canonical || (current !== root && !isInside(root, canonical))) fail("skill-source-unavailable", "Skill source directory escapes its root.");
  const dir = await opendir(current);
  const entries = [];
  try { for await (const entry of dir) entries.push(entry); } finally { await dir.close().catch(() => undefined); }
  const after = await lstat(current).catch(() => undefined);
  if (!after || !after.isDirectory() || after.isSymbolicLink() || before.dev !== after.dev || before.ino !== after.ino) fail("skill-source-unavailable", "Skill source directory changed during traversal.");
  const result: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const fullPath = path.join(current, entry.name);
    const rel = path.relative(root, fullPath).replace(/\\/g, "/");
    await assertNoSymlinkComponents(root, fullPath);
    if (entry.isDirectory()) result.push(...await walkFiles(root, fullPath, state, depth + 1));
    else if (entry.isFile()) {
      if (++state.files > state.maxFiles) fail("skill-source-unavailable", "Skill source exceeds the file count limit.");
      result.push(rel);
    } else fail("skill-source-unavailable", `Unsupported source entry: ${rel}`);
  }
  return result.sort();
};

const packageChecksum = async (root: string, files: string[]) => {
  const hash = createHash("sha256");
  for (const rel of files) {
    const { bytes } = await readContainedFile({ projectRoot: root, canonicalRoot: root, target: path.join(root, rel), phase: "verification" });
    hash.update(rel).update("\0").update(bytes).update("\0");
  }
  return `sha256:${hash.digest("hex")}`;
};

const readSourceBytes = async (root: string, rel: string, maxBytes: number): Promise<Buffer> => {
  normalizeRelativePath(rel, "inventory path");
  if (!isAllowedInventoryPath(rel)) fail("skill-path-blocked", `Inventory path is not an allowed text file: ${rel}`);
  const target = path.join(root, ...rel.split("/"));
  await assertNoSymlinkComponents(root, target);
  try {
    const { bytes } = await readContainedFile({ projectRoot: root, canonicalRoot: root, target, phase: "verification" });
    if (bytes.byteLength > maxBytes) fail("skill-file-unsupported", `Skill file exceeds the configured size limit: ${rel}`);
    if (!isTextUtf8(bytes)) fail("skill-file-unsupported", `Skill file is not valid UTF-8 text: ${rel}`);
    return bytes;
  } catch (e) {
    if (e instanceof RouterReaderError) throw e;
    if (e instanceof ContainedFileReadError) fail("skill-source-unavailable", e.message);
    return fail("skill-source-unavailable", `Skill file could not be read securely: ${rel}`);
  }
};

export type SourceSnapshotInput = {
  skillId: string; source: PreparedSkillSource; version: string; packageChecksum: string; auditDigest: string;
  sourceRoot: string; authorizedRoot?: string; locator: SkillSourceSnapshot["locator"];
  mandatoryPaths?: string[]; maxSingleFileBytes?: number;
};
export type SourceSnapshotOptions = { maxSingleFileBytes?: number; maxSourceFiles?: number; maxSourceDepth?: number };

export const createSkillSourceSnapshot = async (input: SourceSnapshotInput, options: SourceSnapshotOptions = {}): Promise<SkillSourceSnapshot> => {
  assertDigest(input.packageChecksum, "packageChecksum");
  assertDigest(input.auditDigest, "auditDigest");
  if (input.locator.kind === "installed" && input.authorizedRoot === undefined) fail("skill-path-blocked", "Installed source snapshots require an authorized project root.");
  if (input.authorizedRoot !== undefined) await containedSourceRoot(input.authorizedRoot, input.sourceRoot);
  const root = await canonicalSourceRoot(input.sourceRoot);
  const allFiles = await walkFiles(root, root, { files: 0, maxFiles: options.maxSourceFiles ?? defaultMaxSourceFiles, maxDepth: options.maxSourceDepth ?? defaultMaxSourceDepth });
  const allowedFiles = allFiles.filter(isAllowedInventoryPath);
  const mandatory = new Set((input.mandatoryPaths ?? ["SKILL.md"]).map((v) => normalizeRelativePath(v, "mandatory path")));
  const available = new Set(allowedFiles);
  for (const req of mandatory) if (!available.has(req)) fail("skill-file-not-found", `Mandatory skill file is not available: ${req}`);

  const maxBytes = options.maxSingleFileBytes ?? input.maxSingleFileBytes ?? defaultSingleFileBytes;
  const files: SkillSourceSnapshot["files"] = [];
  for (const rel of allowedFiles) {
    const mimeType = fileMimeType(rel);
    if (!mimeType) continue;
    try {
      const bytes = await readSourceBytes(root, rel, maxBytes);
      files.push({ path: rel, checksum: digestBytes(bytes), bytes: bytes.byteLength, mimeType, mandatory: mandatory.has(rel) });
    } catch (e) { if (mandatory.has(rel)) throw e; }
  }
  if (await packageChecksum(root, allFiles) !== input.packageChecksum) fail("stale-skill-checksum", `Skill package checksum is stale: ${input.skillId}`);
  return { skillId: input.skillId, source: input.source, version: input.version, packageChecksum: input.packageChecksum, auditDigest: input.auditDigest, rootIdentity: digestText(root), locator: input.locator, files };
};

export const createSkillSourceSnapshots = async (inputs: SourceSnapshotInput[], options: SourceSnapshotOptions = {}) =>
  (await Promise.all(inputs.map((i) => createSkillSourceSnapshot(i, options)))).sort((a, b) => a.skillId.localeCompare(b.skillId));

export const computeSourcePackageChecksum = async (sourceRoot: string) => {
  const root = await canonicalSourceRoot(sourceRoot);
  return packageChecksum(root, await walkFiles(root));
};

export type RouterReaderLimits = { chunkBytes?: number; maxSingleFileBytes?: number; maxAdditionalReadBytes?: number; maxSourceFiles?: number; maxSourceDepth?: number };
export type RouterSourceReaderOptions = RouterReaderLimits & {
  bundledRegistryRoot?: string; testFixtureRegistryRoot?: string;
  resolveInstalledRoot?: (installedPath: string) => string | Promise<string>;
  prepareMandatorySkillComplete?: (input: { run: RouterRun; skillId: string; packageChecksum: string }) => Promise<RouterRuntimeUpdate>;
  onMandatorySkillComplete?: (input: { run: RouterRun; skillId: string; packageChecksum: string }) => Promise<void>;
};
export type RouterReaderErrorCode =
  | "skill-not-selected" | "skill-source-unavailable" | "skill-file-not-found" | "skill-path-blocked"
  | "skill-file-unsupported" | "stale-skill-checksum" | "read-request-conflict" | "read-order-invalid"
  | "context-budget-exceeded" | "run-integrity";

export class RouterReaderError extends Error {
  readonly code: RouterReaderErrorCode;
  constructor(code: RouterReaderErrorCode, message: string) { super(message); this.name = "RouterReaderError"; this.code = code; }
}

const allRunSelections = (run: RouterRun) => [
  run.selections.primary, ...run.selections.environment, ...run.selections.companions, ...run.selections.verification, ...run.selections.agentContext,
];
const selectedSkillIds = (run: RouterRun) => new Set(allRunSelections(run).map(({ skillId }) => skillId));
const snapshotFor = (run: RouterRun, skillId: string) => {
  if (!selectedSkillIds(run).has(skillId)) fail("skill-not-selected", `Skill is not selected: ${skillId}`);
  return run.sourceInventory.find((c) => c.skillId === skillId) ?? fail("skill-source-unavailable", `Selected skill source is unavailable: ${skillId}`);
};
const completeOffset = (receipts: RouterReadReceipt[], skillId: string, rel: string) => {
  let offset = 0;
  for (const c of receipts.filter((r) => r.skillId === skillId && r.path === rel).sort((a, b) => a.offset - b.offset)) {
    if (c.offset !== offset) break;
    offset += c.bytes;
  }
  return offset;
};
const isSnapshotMandatoryComplete = (ledger: RouterReadReceipt[], snap: SkillSourceSnapshot) =>
  snap.files.filter(({ mandatory }) => mandatory).every((f) => completeOffset(ledger, snap.skillId, f.path) === f.bytes);
const isRunMandatoryComplete = (run: RouterRun, ledger = run.readLedger) => {
  const selected = selectedSkillIds(run);
  return run.sourceInventory.filter(({ skillId }) => selected.has(skillId)).every((s) => isSnapshotMandatoryComplete(ledger, s));
};

const validateReadLedger = (run: RouterRun) => {
  const selected = selectedSkillIds(run);
  const reqIds = new Set<string>(), revIds = new Set<number>();
  const mandatoryFiles = run.sourceInventory.filter(({ skillId }) => selected.has(skillId))
    .flatMap((snapshot) => snapshot.files.filter(({ mandatory }) => mandatory).map((file) => ({ snapshot, file })));
  const mandProg = new Map(mandatoryFiles.map(({ snapshot, file }) => [`${snapshot.skillId}\0${file.path}`, 0]));
  const optProg = new Map<string, number>();

  for (const r of [...run.readLedger].sort((a, b) => a.resultingReadRevision - b.resultingReadRevision)) {
    if (reqIds.has(r.readRequestId) || revIds.has(r.resultingReadRevision)) fail("run-integrity", "Persisted read ledger contains duplicate request or revision identities.");
    reqIds.add(r.readRequestId); revIds.add(r.resultingReadRevision);
    if (r.resultingReadRevision !== r.expectedReadRevision + 1 || r.resultingReadRevision > run.readRevision || r.bytes <= 0 || r.offset < 0) fail("run-integrity", "Persisted read ledger contains an invalid revision or byte range.");
    assertDigest(r.fileChecksum, "read receipt fileChecksum");
    assertDigest(r.chunkChecksum, "read receipt chunkChecksum");
    const snap = run.sourceInventory.find(({ skillId }) => skillId === r.skillId);
    if (!snap || !selected.has(r.skillId)) return fail("run-integrity", "Persisted read ledger references an unselected skill.");
    const file = snap.files.find(({ path: p }) => p === r.path);
    if (!file || r.offset + r.bytes > file.bytes) fail("run-integrity", "Persisted read ledger references a file outside its snapshot range.");
    const key = `${r.skillId}\0${r.path}`, prog = r.mode === "mandatory-next" ? mandProg : optProg, expOff = prog.get(key) ?? 0;
    if (r.offset !== expOff) fail("run-integrity", "Persisted read ledger contains a gap or overlap.");
    if (r.mode === "mandatory-next") {
      const first = mandatoryFiles.find(({ snapshot, file: f }) => (mandProg.get(`${snapshot.skillId}\0${f.path}`) ?? 0) < f.bytes);
      if (!first || first.snapshot.skillId !== r.skillId || first.file.path !== r.path) fail("run-integrity", "Mandatory read ledger order is invalid.");
    } else if (mandatoryFiles.some(({ snapshot, file: f }) => (mandProg.get(`${snapshot.skillId}\0${f.path}`) ?? 0) < f.bytes)) {
      fail("run-integrity", "Optional read was recorded before mandatory reads completed.");
    }
    prog.set(key, expOff + r.bytes);
  }
};

const safeChunkEnd = (bytes: Uint8Array, offset: number, requestedEnd: number) => {
  let end = Math.min(bytes.byteLength, requestedEnd);
  while (end > offset && end < bytes.byteLength && (bytes[end] & 0xc0) === 0x80) end -= 1;
  if (end === offset && offset < bytes.byteLength) {
    end = Math.min(bytes.byteLength, offset + 1);
    while (end < bytes.byteLength && (bytes[end] & 0xc0) === 0x80) end += 1;
  }
  return end;
};

const output = (
  run: RouterRun, input: ReadRunSkillFileInput, receipt: RouterReadReceipt, content: string,
  totalBytes: number, complete: boolean, skillMandatoryReadsComplete: boolean, runMandatoryReadsComplete: boolean,
): ReadRunSkillFileResult => ({
  ok: true, schemaVersion: "router-read-result/1.0", routerRunId: run.routerRunId, runtimeRunId: run.runtime.runId,
  runtime: run.runtime.kind, readRequestId: input.readRequestId, readRevision: receipt.resultingReadRevision,
  skillId: receipt.skillId, path: receipt.path,
  mimeType: run.sourceInventory.find(({ skillId }) => skillId === receipt.skillId)?.files.find(({ path: p }) => p === receipt.path)?.mimeType ?? "text/plain",
  content, fileChecksum: receipt.fileChecksum, chunkChecksum: receipt.chunkChecksum,
  deliveredOffset: receipt.offset, deliveredBytes: receipt.bytes, totalBytes, complete,
  readStatus: { fileComplete: complete, skillMandatoryReadsComplete, runMandatoryReadsComplete },
});

export class RouterSourceReader {
  private readonly projectRoot: string;
  private readonly store: RouterStore;
  private readonly options: RouterSourceReaderOptions;

  constructor(projectRoot: string, store: RouterStore, options: RouterSourceReaderOptions = {}) {
    this.projectRoot = path.resolve(projectRoot); this.store = store; this.options = options;
  }

  private async sourceRoot(snap: SkillSourceSnapshot) {
    if (snap.locator.kind === "installed") {
      const resolved = this.options.resolveInstalledRoot ? await this.options.resolveInstalledRoot(snap.locator.installedPath) : path.resolve(this.projectRoot, snap.locator.installedPath);
      return containedSourceRoot(this.projectRoot, resolved);
    }
    const regRoot = snap.source === "bundled-registry" ? this.options.bundledRegistryRoot : this.options.testFixtureRegistryRoot;
    if (!regRoot) return fail("skill-source-unavailable", `No registry root is configured for ${snap.skillId}`);
    return containedSourceRoot(regRoot, path.join(regRoot, "skills", snap.locator.skillId));
  }

  private async verifySnapshot(snap: SkillSourceSnapshot) {
    const root = await this.sourceRoot(snap);
    if (digestText(root) !== snap.rootIdentity) fail("stale-skill-checksum", `Skill source root identity is stale: ${snap.skillId}`);
    const allFiles = await walkFiles(root, root, { files: 0, maxFiles: this.options.maxSourceFiles ?? defaultMaxSourceFiles, maxDepth: this.options.maxSourceDepth ?? defaultMaxSourceDepth });
    if (await packageChecksum(root, allFiles) !== snap.packageChecksum) fail("stale-skill-checksum", `Skill package checksum is stale: ${snap.skillId}`);
    return root;
  }

  private async readChunk(root: string, file: SkillSourceSnapshot["files"][number], offset: number, requestedBytes: number) {
    const bytes = await readSourceBytes(root, file.path, this.options.maxSingleFileBytes ?? defaultSingleFileBytes);
    if (bytes.byteLength !== file.bytes || digestBytes(bytes) !== file.checksum) fail("stale-skill-checksum", `Skill file checksum is stale: ${file.path}`);
    const end = safeChunkEnd(bytes, offset, offset + requestedBytes);
    const chunk = bytes.subarray(offset, end);
    if (!chunk.byteLength && offset < bytes.byteLength) fail("read-order-invalid", "Reader could not produce a UTF-8 chunk.");
    return { bytes, chunk, content: new TextDecoder("utf-8", { fatal: true }).decode(chunk), end };
  }

  async read(input: ReadRunSkillFileInput): Promise<ReadRunSkillFileResult> {
    if (!uuidPattern.test(input.readRequestId)) fail("run-integrity", "readRequestId must be a UUID.");
    const run = await this.store.read(input.routerRunId);
    validateReadLedger(run);

    const prev = run.readLedger.find(({ readRequestId }) => readRequestId === input.readRequestId);
    if (prev) {
      if (prev.expectedReadRevision !== input.expectedReadRevision || prev.mode !== input.mode || (input.mode === "optional-file" && (prev.skillId !== input.skillId || prev.path !== input.path))) {
        fail("read-request-conflict", `readRequestId is already bound to a different request: ${input.readRequestId}`);
      }
      const snap = snapshotFor(run, prev.skillId);
      const file = snap.files.find(({ path: p }) => p === prev.path) ?? fail("run-integrity", "Persisted read receipt references a file outside inventory.");
      const chunk = await this.readChunk(await this.verifySnapshot(snap), file, prev.offset, prev.bytes);
      if (digestBytes(chunk.chunk) !== prev.chunkChecksum) fail("stale-skill-checksum", "Persisted read receipt checksum is stale.");
      const cur = await this.store.read(input.routerRunId);
      const curSnap = cur.sourceInventory.find(({ skillId }) => skillId === prev.skillId);
      return output(cur, input, prev, chunk.content, file.bytes, prev.offset + prev.bytes === file.bytes, curSnap ? isSnapshotMandatoryComplete(cur.readLedger, curSnap) : false, isRunMandatoryComplete(cur));
    }

    if (!Number.isSafeInteger(input.expectedReadRevision) || input.expectedReadRevision < 0) fail("read-order-invalid", "expectedReadRevision is invalid.");
    if (run.readRevision !== input.expectedReadRevision) fail("read-order-invalid", "Read revision is stale or another read committed first.");
    const selectedIds = selectedSkillIds(run);
    const mandatoryFiles = run.sourceInventory.filter(({ skillId }) => selectedIds.has(skillId))
      .flatMap((snapshot) => snapshot.files.filter(({ mandatory }) => mandatory).map((file) => ({ snapshot, file })));

    let chosen: { snapshot: SkillSourceSnapshot; file: SkillSourceSnapshot["files"][number] };
    if (input.mode === "mandatory-next") {
      chosen = mandatoryFiles.find(({ snapshot, file }) => completeOffset(run.readLedger, snapshot.skillId, file.path) < file.bytes)
        ?? fail("read-order-invalid", "All mandatory skill files are already complete.");
    } else {
      const rel = normalizeRelativePath(input.path, "path");
      const snapshot = snapshotFor(run, input.skillId);
      const file = snapshot.files.find((c) => c.path === rel) ?? fail("skill-file-not-found", "Requested path is not present in the persisted source inventory.");
      if (!isRunMandatoryComplete(run)) fail("read-order-invalid", "Optional files are available only after mandatory reads complete.");
      chosen = { snapshot, file };
    }

    const root = await this.verifySnapshot(chosen.snapshot);
    const offset = completeOffset(run.readLedger, chosen.snapshot.skillId, chosen.file.path);
    const chunkBytes = this.options.chunkBytes ?? defaultChunkBytes;
    if (!Number.isSafeInteger(chunkBytes) || chunkBytes < 4) fail("run-integrity", "chunkBytes must be at least 4 bytes.");
    const additionalBytes = run.readLedger.filter(({ mode }) => mode === "optional-file").reduce((t, r) => t + r.bytes, 0);
    const allowedBytes = input.mode === "optional-file" ? Math.max(0, (this.options.maxAdditionalReadBytes ?? defaultAdditionalReadBytes) - additionalBytes) : chunkBytes;
    if (allowedBytes < 1) fail("context-budget-exceeded", "Optional read budget is exhausted.");

    const chunk = await this.readChunk(root, chosen.file, offset, Math.min(chunkBytes, allowedBytes));
    const resultingReadRevision = run.readRevision + 1;
    const receipt: RouterReadReceipt = {
      readRequestId: input.readRequestId, expectedReadRevision: input.expectedReadRevision, resultingReadRevision,
      mode: input.mode, skillId: chosen.snapshot.skillId, path: chosen.file.path, fileChecksum: chosen.file.checksum,
      offset, bytes: chunk.chunk.byteLength, chunkChecksum: digestBytes(chunk.chunk), deliveredAt: new Date().toISOString(),
    };
    const nextLedger = [...run.readLedger, receipt];
    const wasSkillComplete = isSnapshotMandatoryComplete(run.readLedger, chosen.snapshot);
    const skillMandatory = isSnapshotMandatoryComplete(nextLedger, chosen.snapshot);
    const runMandatory = isRunMandatoryComplete(run, nextLedger);
    const nextRun: RouterRun = {
      ...run, revision: run.revision + 1, state: runMandatory ? "ready" : "reading",
      readRevision: resultingReadRevision, readLedger: nextLedger, updatedAt: new Date().toISOString(),
    };
    const result = output(nextRun, input, receipt, chunk.content, chosen.file.bytes, chunk.end === chosen.file.bytes, skillMandatory, runMandatory);
    const completedSkill = input.mode === "mandatory-next" && skillMandatory && !wasSkillComplete;
    const pkgChecksum = allRunSelections(run).find(({ skillId }) => skillId === result.skillId)?.packageChecksum ?? chosen.snapshot.packageChecksum;

    if (completedSkill && this.options.prepareMandatorySkillComplete) {
      await this.store.journaledUpdate({ routerRun: nextRun, ...(await this.options.prepareMandatorySkillComplete({ run: nextRun, skillId: result.skillId, packageChecksum: pkgChecksum })) });
    } else {
      await this.store.update(input.routerRunId, (cur) => {
        if (cur.revision !== run.revision || cur.readRevision !== run.readRevision) fail("read-order-invalid", "Read revision is stale or another read committed first.");
        return { ...nextRun, revision: cur.revision };
      });
      if (completedSkill) await this.options.onMandatorySkillComplete?.({ run: nextRun, skillId: result.skillId, packageChecksum: pkgChecksum });
    }
    return result;
  }
}

export { defaultAdditionalReadBytes, defaultChunkBytes, defaultSingleFileBytes, digestBytes };

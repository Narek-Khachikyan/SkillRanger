import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import path from "node:path";

export type ContainedFileReadPhase = "ingestion" | "verification";
export const internalContainedFileReadHooks: Partial<Record<ContainedFileReadPhase, (target: string) => void | Promise<void>>> = {};
export class ContainedFileReadError extends Error {}

const containedBy = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};
const sameId = (a: { dev: number | bigint; ino: number | bigint }, b: { dev: number | bigint; ino: number | bigint }) => a.dev === b.dev && a.ino === b.ino;

export const readContainedFile = async (input: { projectRoot: string; canonicalRoot?: string; target: string; phase: ContainedFileReadPhase }) => {
  let handle: FileHandle | undefined;
  try {
    const [canonicalRoot, leaf] = await Promise.all([input.canonicalRoot ?? realpath(input.projectRoot), lstat(input.target)]);
    if (!leaf.isFile() || leaf.isSymbolicLink()) throw new ContainedFileReadError("Contained source must be a real file, not a symlink.");
    const canonicalBefore = await realpath(input.target);
    if (!containedBy(canonicalRoot, canonicalBefore)) throw new ContainedFileReadError("Contained source must stay inside the project root.");
    handle = await open(input.target, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat(), bytes = await handle.readFile();
    try { await internalContainedFileReadHooks[input.phase]?.(input.target); } catch { /* Test hook. */ }
    const [leafAfter, canonicalAfter] = await Promise.all([lstat(input.target), realpath(input.target)]);
    if (canonicalAfter !== canonicalBefore || !containedBy(canonicalRoot, canonicalAfter)) throw new ContainedFileReadError("Contained source changed containment while it was read.");
    if (!info.isFile() || !leafAfter.isFile() || leafAfter.isSymbolicLink() || !sameId(leaf, info) || !sameId(info, leafAfter) || info.size !== bytes.byteLength) {
      throw new ContainedFileReadError("Contained source changed while it was read.");
    }
    return { bytes, stat: info };
  } catch (e) {
    if (e instanceof ContainedFileReadError) throw e;
    throw new ContainedFileReadError("Contained source could not be read securely.");
  } finally { await handle?.close().catch(() => undefined); }
};

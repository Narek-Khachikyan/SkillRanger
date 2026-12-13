import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";

export const readJson = async <T>(file: string): Promise<T> =>
  JSON.parse(await readFile(path.resolve(file), "utf8")) as T;

export const isContained = (root: string, candidate: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};

export const canonicalPath = async (target: string): Promise<string> => {
  let cursor = path.resolve(target);
  const suffix: string[] = [];
  while (!(await lstat(cursor).catch(() => undefined))) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    suffix.unshift(path.basename(cursor));
    cursor = parent;
  }
  return path.join(await realpath(cursor).catch(() => cursor), ...suffix);
};

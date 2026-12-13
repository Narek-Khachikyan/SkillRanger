import { lstat, realpath, readlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InstallScope } from "../types.ts";
import { setupAgentTypes } from "./agents.ts";
import { getAgentSkillsDir, getCanonicalSkillsDir } from "./codex.ts";

const isPathSafe = (basePath: string, targetPath: string) => {
  const base = path.resolve(basePath);
  const target = path.resolve(targetPath);
  return target === base || target.startsWith(`${base}${path.sep}`);
};

export class InvalidInstalledPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidInstalledPathError";
  }
}

export const resolvePathForScope = (projectRoot: string, scope: InstallScope | string, targetPath: string) => {
  if (scope === "user") {
    const home = os.homedir();
    return targetPath.startsWith("~") ? path.resolve(home, targetPath.slice(1).replace(/^[/\\]+/, "")) : path.resolve(home, targetPath);
  }
  return path.resolve(projectRoot, targetPath);
};

const walkParentsNoSymlink = async (base: string, relative: string) => {
  const parts = relative.split(path.sep).filter(Boolean);
  let current = base;
  for (let i = 0; i < parts.length - 1; i++) {
    current = path.join(current, parts[i]);
    const info = await lstat(current).catch(() => undefined);
    if (!info) throw new InvalidInstalledPathError(`Parent path component does not exist: ${path.relative(base, current)}`);
    if (info.isSymbolicLink()) throw new InvalidInstalledPathError(`Parent path component contains a symlink: ${path.relative(base, current)}`);
  }
};

export const resolveInstalledSkillRoot = async (
  projectRoot: string,
  installedPath: string,
  scope: "repo" | "user" = "repo",
): Promise<string> => {
  let walkBase: string;
  let fullPath: string;
  let canonicalBase: string;
  let checkDirSafe: (realTarget: string) => void;
  let checkSymlinkSafe: (realTarget: string, canonicalBaseReal: string) => void;

  if (scope === "user") {
    canonicalBase = path.resolve(getCanonicalSkillsDir({ scope: "user" }));
    const allowedBases = [canonicalBase];
    for (const agent of setupAgentTypes) {
      try { allowedBases.push(path.resolve(getAgentSkillsDir(agent, { scope: "user" }))); } catch { /* unsupported */ }
    }
    const home = path.resolve(os.homedir());
    fullPath = installedPath.startsWith("~") ? path.resolve(home, installedPath.slice(1).replace(/^[/\\]+/, "")) : path.resolve(installedPath);
    const matchingBase = allowedBases.find((b) => isPathSafe(b, fullPath));
    if (!matchingBase) throw new InvalidInstalledPathError(`User-scoped installed path is not within an allowed managed user skill directory: ${installedPath}`);
    walkBase = matchingBase;
    checkDirSafe = (realTarget) => {
      if (!allowedBases.some((b) => isPathSafe(b, realTarget))) {
        throw new InvalidInstalledPathError(`Installed skill directory target escaped allowed user skill directories: ${installedPath}`);
      }
    };
    checkSymlinkSafe = (realTarget, baseReal) => {
      if (!isPathSafe(baseReal, realTarget) && !isPathSafe(canonicalBase, realTarget)) {
        throw new InvalidInstalledPathError(`Symlink target is not within canonical user skill directory: ${installedPath}`);
      }
    };
  } else {
    walkBase = path.resolve(projectRoot);
    const rootInfo = await lstat(walkBase).catch(() => undefined);
    if (!rootInfo?.isDirectory() || rootInfo.isSymbolicLink()) throw new InvalidInstalledPathError("Project root must be a real directory.");
    const canonicalRoot = await realpath(walkBase);
    fullPath = path.resolve(walkBase, installedPath);
    if (!isPathSafe(walkBase, fullPath)) throw new InvalidInstalledPathError(`Installed path escaped project root: ${installedPath}`);
    canonicalBase = path.resolve(walkBase, ".agents", "skills");
    checkDirSafe = (realTarget) => {
      if (!isPathSafe(canonicalRoot, realTarget)) throw new InvalidInstalledPathError(`Installed skill directory escaped project root: ${installedPath}`);
    };
    checkSymlinkSafe = (realTarget, baseReal) => {
      if (!isPathSafe(canonicalRoot, realTarget)) throw new InvalidInstalledPathError(`Installed skill symlink target escaped project root: ${installedPath}`);
      if (!isPathSafe(baseReal, realTarget) && !isPathSafe(canonicalBase, realTarget)) {
        throw new InvalidInstalledPathError(`Symlink target is not within canonical skill directory: ${installedPath}`);
      }
    };
  }

  const relative = path.relative(walkBase, fullPath);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new InvalidInstalledPathError(`Invalid ${scope === "user" ? "user-scoped " : ""}installed path${scope === "user" ? " location" : " relative location"}: ${installedPath}`);
  }
  await walkParentsNoSymlink(walkBase, relative);

  const leafInfo = await lstat(fullPath).catch(() => undefined);
  if (!leafInfo) throw new InvalidInstalledPathError(`Installed skill path does not exist: ${installedPath}`);
  if (leafInfo.isSymbolicLink()) {
    const rawTarget = await readlink(fullPath);
    const realTarget = await realpath(path.resolve(path.dirname(fullPath), rawTarget)).catch(() => undefined);
    if (!realTarget) throw new InvalidInstalledPathError(`Symlink target does not exist for: ${installedPath}`);
    const baseReal = await realpath(canonicalBase).catch(() => canonicalBase);
    checkSymlinkSafe(realTarget, baseReal);
    return realTarget;
  }
  if (leafInfo.isDirectory()) {
    const realTarget = await realpath(fullPath);
    checkDirSafe(realTarget);
    return realTarget;
  }
  throw new InvalidInstalledPathError(`Installed skill path is neither a directory nor a valid symlink: ${installedPath}`);
};

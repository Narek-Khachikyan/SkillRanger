#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import * as nodeModule from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const stripTypeScriptTypes =
  typeof nodeModule.stripTypeScriptTypes === "function" ? nodeModule.stripTypeScriptTypes : undefined;

const ROOTS = ["src", "tests", "scripts"];
const EXTENSIONS = new Set([".ts", ".mts", ".mjs"]);

async function collectFiles(dir) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(fullPath)));
    } else if (entry.isFile() && EXTENSIONS.has(path.extname(entry.name))) {
      files.push(fullPath);
    }
  }
  return files;
}

const checkModuleStdin = (jsSource) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "--check"], {
      stdio: ["pipe", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `node --check exited with code ${code}`));
    });
    child.stdin.end(jsSource);
  });

const checkFile = async (file) => {
  const ext = path.extname(file);
  if ((ext === ".ts" || ext === ".mts") && stripTypeScriptTypes) {
    const source = await readFile(file, "utf8");
    const stripped = stripTypeScriptTypes(source, { mode: "strip" });
    await checkModuleStdin(stripped);
    return;
  }
  try {
    await execFileAsync(process.execPath, ["--check", file]);
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr).trim() : String(error);
    throw new Error(stderr);
  }
};

const files = (await Promise.all(ROOTS.map((root) => collectFiles(root)))).flat().sort();
const concurrency = Math.max(2, Math.min(os.availableParallelism?.() ?? 4, 8));
const failures = [];
let index = 0;

await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (index < files.length) {
      const file = files[index++];
      try {
        await checkFile(file);
      } catch (error) {
        failures.push({ file, stderr: error instanceof Error ? error.message : String(error) });
      }
    }
  }),
);

if (failures.length > 0) {
  for (const { file, stderr } of failures) {
    console.error(`Syntax check failed: ${file}\n${stderr}`);
  }
  process.exitCode = 1;
} else {
  console.log(`Syntax check passed: ${files.length} files`);
}

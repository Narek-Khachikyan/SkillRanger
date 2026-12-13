#!/usr/bin/env node
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cliCommandDefinitions } from "../src/cli/commands.ts";
import { mcpTools } from "../src/mcp/tools.ts";
import { extractExports, extractRelativeImports } from "./ts-ast.ts";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const asJson = args.includes("--json");
const targetModule = args.find((arg) => !arg.startsWith("-"));

async function collectTsFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectTsFiles(fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

const toPosix = (filePath) => path.relative(rootDir, filePath).split(path.sep).join("/");

const moduleOf = (relPath) => {
  const parts = relPath.split("/");
  if (parts[0] !== "src") return null;
  return parts.length === 2 ? "(root)" : parts[1];
};

const resolveImports = (source, filePath) =>
  extractRelativeImports(filePath, source).map(({ specifier }) =>
    toPosix(path.resolve(path.dirname(filePath), specifier)),
  );

async function main() {
  const srcFiles = (await collectTsFiles(path.join(rootDir, "src"))).sort();
  const testFiles = (await collectTsFiles(path.join(rootDir, "tests"))).sort();

  const modules = new Map();
  const fileRecords = new Map();

  for (const filePath of srcFiles) {
    const rel = toPosix(filePath);
    const mod = moduleOf(rel);
    const content = await readFile(filePath, "utf8");
    const lines = content.split("\n").length;
    const imports = resolveImports(content, filePath);
    const exports = extractExports(filePath, content);
    fileRecords.set(rel, { rel, mod, lines, imports, exports });

    if (!modules.has(mod)) {
      modules.set(mod, { name: mod, files: [], lines: 0, deps: new Set(), dependents: new Set(), tests: new Set() });
    }
    const entry = modules.get(mod);
    entry.files.push({ path: rel, lines, exports });
    entry.lines += lines;
  }

  for (const record of fileRecords.values()) {
    const fromMod = modules.get(record.mod);
    for (const target of record.imports) {
      const toMod = moduleOf(target);
      if (toMod && toMod !== record.mod && modules.has(toMod)) {
        fromMod.deps.add(toMod);
        modules.get(toMod).dependents.add(record.mod);
      }
    }
  }

  const testMap = [];
  for (const filePath of testFiles) {
    const rel = toPosix(filePath);
    if (!rel.endsWith(".test.ts")) continue;
    const content = await readFile(filePath, "utf8");
    const imports = resolveImports(content, filePath);
    const touched = new Set();
    for (const target of imports) {
      const toMod = moduleOf(target);
      if (toMod && modules.has(toMod)) {
        touched.add(toMod);
        modules.get(toMod).tests.add(rel);
      }
    }
    if (content.includes("src/cli/index.ts") && modules.has("cli")) {
      touched.add("cli");
      modules.get("cli").tests.add(rel);
    }
    if (content.includes("src/mcp/server.ts") && modules.has("mcp")) {
      touched.add("mcp");
      modules.get("mcp").tests.add(rel);
    }
    testMap.push({ test: rel, modules: [...touched].sort() });
  }

  const domains = (await readdir(path.join(rootDir, "domains"), { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  const skills = (await readdir(path.join(rootDir, "registry/skills"), { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();

  const serializeModule = (m) => ({
    name: m.name,
    fileCount: m.files.length,
    lines: m.lines,
    deps: [...m.deps].sort(),
    dependents: [...m.dependents].sort(),
    tests: [...m.tests].sort(),
    files: m.files,
  });

  if (targetModule) {
    const mod = modules.get(targetModule);
    if (!mod) {
      const available = [...modules.keys()].sort().join(", ");
      console.error(`Unknown module "${targetModule}". Available: ${available}`);
      process.exitCode = 1;
      return;
    }
    const detail = serializeModule(mod);
    if (asJson) {
      console.log(JSON.stringify(detail, null, 2));
      return;
    }
    console.log(`Module: src/${detail.name === "(root)" ? "" : `${detail.name}/`} (${detail.fileCount} files, ${detail.lines} lines)`);
    console.log(`Depends on: ${detail.deps.join(", ") || "(none)"}`);
    console.log(`Imported by: ${detail.dependents.join(", ") || "(none)"}`);
    console.log(`\nFiles:`);
    for (const f of detail.files) {
      const exp = f.exports.length > 0 ? ` — exports: ${f.exports.slice(0, 8).join(", ")}${f.exports.length > 8 ? ` (+${f.exports.length - 8})` : ""}` : "";
      console.log(`  ${f.path} (${f.lines}L)${exp}`);
    }
    console.log(`\nTests (${detail.tests.length}):`);
    for (const t of detail.tests) console.log(`  ${t}`);
    return;
  }

  const summary = {
    modules: [...modules.values()].map(serializeModule).sort((a, b) => a.name.localeCompare(b.name)),
    cliCommands: cliCommandDefinitions.map((c) => ({ name: c.name, aliases: c.aliases ?? [], description: c.description })),
    mcpTools: mcpTools.map((t) => ({
      name: t.name,
      effect: t._meta?.["skillranger/effect"] ?? "unknown",
      confirmation: t._meta?.["skillranger/confirmation"] ?? "unknown",
    })),
    domains,
    skillCount: skills.length,
    testCount: testMap.length,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log(`SkillRanger Repo Map (${srcFiles.length} src files, ${summary.testCount} test suites, ${domains.length} domains, ${skills.length} skills)\n`);
  console.log("Modules (run `pnpm map <module>` for files, exports, and tests):");
  for (const m of summary.modules) {
    const deps = m.deps.length > 0 ? ` -> ${m.deps.join(", ")}` : "";
    console.log(`  ${m.name.padEnd(14)} ${String(m.fileCount).padStart(2)} files  ${String(m.lines).padStart(5)}L  ${String(m.tests.length).padStart(2)} tests${deps}`);
  }
  console.log(`\nCLI commands (${summary.cliCommands.length}):`);
  console.log(`  ${summary.cliCommands.map((c) => c.name).join(", ")}`);
  console.log(`\nMCP tools (${summary.mcpTools.length}):`);
  const readTools = summary.mcpTools.filter((t) => t.effect === "read-only").map((t) => t.name);
  const writeTools = summary.mcpTools.filter((t) => t.effect !== "read-only").map((t) => t.name);
  console.log(`  read-only (${readTools.length}): ${readTools.join(", ")}`);
  console.log(`  mutating  (${writeTools.length}): ${writeTools.join(", ")}`);
  console.log(`\nDomains (${domains.length}): ${domains.join(", ")}`);
}

await main();

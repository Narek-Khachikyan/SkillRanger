import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { cliCommandDefinitions } from "../src/cli/commands.ts";
import { callMcpTool, mcpTools } from "../src/mcp/tools.ts";
import { extractRelativeImports } from "../scripts/ts-ast.ts";

const rootDir = path.resolve(".");
const toPosix = (filePath: string) => path.relative(rootDir, filePath).split(path.sep).join("/");

const collectFiles = async (dir: string, ext: string): Promise<string[]> => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await collectFiles(full, ext)));
    else if (entry.isFile() && entry.name.endsWith(ext)) files.push(full);
  }
  return files;
};

const topLayer = (relPath: string) => {
  const parts = relPath.split("/");
  return parts[0] === "src" && parts.length > 2 ? parts[1] : "(root)";
};

test("package.json preserves zero runtime dependencies", async () => {
  const pkg = JSON.parse(await readFile(path.join(rootDir, "package.json"), "utf8")) as Record<string, unknown>;
  assert.equal(pkg.dependencies, undefined, "SkillRanger must have zero runtime dependencies.");
  assert.equal(pkg.optionalDependencies, undefined, "SkillRanger must have zero optional runtime dependencies.");
});

test("all relative imports under src/ use explicit .ts or .json extensions", async () => {
  const srcFiles = await collectFiles(path.join(rootDir, "src"), ".ts");
  const violations: string[] = [];
  for (const file of srcFiles) {
    const source = await readFile(file, "utf8");
    for (const imp of extractRelativeImports(file, source)) {
      if (!imp.specifier.endsWith(".ts") && !imp.specifier.endsWith(".json")) {
        violations.push(`${toPosix(file)} -> ${imp.specifier}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Relative imports without explicit .ts/.json extension:\n${violations.join("\n")}`);
});

test("module layer boundaries stay one-way", async () => {
  const srcFiles = await collectFiles(path.join(rootDir, "src"), ".ts");
  const violations: string[] = [];
  const leafLayers = new Set(["scanner", "audit", "lockfile", "config"]);

  for (const file of srcFiles) {
    const rel = toPosix(file);
    const fromLayer = topLayer(rel);
    const source = await readFile(file, "utf8");
    for (const imp of extractRelativeImports(file, source)) {
      const targetRel = toPosix(path.resolve(path.dirname(file), imp.specifier));
      const toLayer = topLayer(targetRel);
      if (toLayer === fromLayer) continue;

      if (fromLayer === "mcp" && toLayer === "cli") {
        violations.push(`${rel} must not import src/cli/ (${targetRel})`);
      }
      if (fromLayer === "cli" && toLayer === "mcp") {
        const isAllowedLazyMcp = rel === "src/cli/index.ts" && targetRel === "src/mcp/server.ts" && imp.dynamic;
        if (!isAllowedLazyMcp) {
          violations.push(`${rel} must not statically import src/mcp/ (${targetRel})`);
        }
      }
      if (fromLayer === "runtime" && (toLayer === "cli" || toLayer === "mcp")) {
        violations.push(`${rel} must not import ${toLayer} (${targetRel})`);
      }
      if (fromLayer === "runtime" && toLayer === "router") {
        const isAllowedStrictService =
          rel === "src/runtime/strict/service.ts"
          && (imp.typeOnly || targetRel === "src/router/metadata.ts");
        if (!isAllowedStrictService) {
          violations.push(`${rel} must not import src/router/ (${targetRel})`);
        }
      }
      if (leafLayers.has(fromLayer) && (toLayer === "cli" || toLayer === "mcp")) {
        violations.push(`${rel} must not import ${toLayer} (${targetRel})`);
      }
    }
  }

  assert.deepEqual(violations, [], `Architecture boundary violations:\n${violations.join("\n")}`);
});

test("MCP tool definitions and CLI command definitions are well-formed and unique", async () => {
  const seenTools = new Set<string>();
  for (const tool of mcpTools) {
    assert.ok(!seenTools.has(tool.name), `Duplicate MCP tool: ${tool.name}`);
    seenTools.add(tool.name);
    assert.ok(tool.title.trim().length > 0, `Missing title on MCP tool ${tool.name}`);
    assert.ok(tool.description.trim().length > 0, `Missing description on MCP tool ${tool.name}`);
    assert.ok(tool.inputSchema && typeof tool.inputSchema === "object", `Missing inputSchema on MCP tool ${tool.name}`);
    assert.ok(tool._meta?.["skillranger/effect"], `Missing skillranger/effect on MCP tool ${tool.name}`);
    assert.ok(tool._meta?.["skillranger/confirmation"], `Missing skillranger/confirmation on MCP tool ${tool.name}`);
  }

  const unknown = await callMcpTool("__nonexistent_tool__", {});
  assert.equal(unknown.isError, true);
  assert.equal((unknown.structuredContent as { code?: string }).code, "unknown-tool");

  const seenCommands = new Set<string>();
  for (const cmd of cliCommandDefinitions) {
    assert.ok(!seenCommands.has(cmd.name), `Duplicate CLI command: ${cmd.name}`);
    seenCommands.add(cmd.name);
    assert.ok(cmd.description.trim().length > 0, `Missing description on CLI command ${cmd.name}`);
    assert.ok(cmd.usages.length > 0, `Missing usages on CLI command ${cmd.name}`);
  }
});

test("all relative markdown links in docs/agents/*.md (and local AGENTS.md if present) resolve to existing paths", async () => {
  const agentDocs = await collectFiles(path.join(rootDir, "docs", "agents"), ".md");
  const rootAgents = path.join(rootDir, "AGENTS.md");
  if (await stat(rootAgents).then(() => true, () => false)) {
    agentDocs.unshift(rootAgents);
  }
  const broken: string[] = [];
  const LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;

  for (const docPath of agentDocs) {
    const content = await readFile(docPath, "utf8");
    for (const match of content.matchAll(LINK_RE)) {
      const rawTarget = match[1].trim();
      if (!rawTarget || rawTarget.startsWith("#") || /^[a-z]+:/i.test(rawTarget)) continue;
      const targetWithoutHash = rawTarget.split("#")[0];
      if (!targetWithoutHash) continue;
      const resolved = path.resolve(path.dirname(docPath), targetWithoutHash);
      try {
        await stat(resolved);
      } catch {
        broken.push(`${toPosix(docPath)} -> ${rawTarget}`);
      }
    }
  }

  assert.deepEqual(broken, [], `Broken links in agent docs:\n${broken.join("\n")}`);
});

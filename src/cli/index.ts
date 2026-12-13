#!/usr/bin/env node
import path from "node:path";
import { readFile } from "node:fs/promises";
import { defaultRegistryRoot, packageRoot } from "../paths.ts";
import { parseCliInvocation, renderCommandHelp, renderRootHelp } from "./commands.ts";

const run = async () => {
  const invocation = parseCliInvocation(process.argv.slice(2));
  if (invocation.kind === "help") {
    console.log(invocation.command ? renderCommandHelp(invocation.command) : renderRootHelp());
    return;
  }
  if (invocation.kind === "version") {
    const pkg = JSON.parse(await readFile(path.join(packageRoot, "package.json"), "utf8")) as { version?: unknown };
    if (typeof pkg.version !== "string" || pkg.version.trim() === "") throw new Error("Package version is missing from package.json.");
    console.log(pkg.version);
    return;
  }
  if (invocation.command === "mcp") {
    (await import("../mcp/server.ts")).startMcpServer();
    return;
  }
  const { dispatchCliCommand } = await import("./dispatch.ts");
  await dispatchCliCommand({ ...invocation, registryRoot: defaultRegistryRoot });
};

run().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});

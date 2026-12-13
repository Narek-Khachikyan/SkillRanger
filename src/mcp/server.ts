#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { handleJsonRpcLine } from "./protocol.ts";
import { initializeRouterContext } from "./router-context.ts";

export const startMcpServer = () => {
  initializeRouterContext();
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    void handleJsonRpcLine(trimmed).then((response) => {
      if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
    });
  });
  return input;
};

const resolveEntrypoint = (filePath: string) => {
  try { return realpathSync(filePath); }
  catch { return path.resolve(filePath); }
};

if (process.argv[1] && resolveEntrypoint(process.argv[1]) === resolveEntrypoint(fileURLToPath(import.meta.url))) {
  startMcpServer();
}

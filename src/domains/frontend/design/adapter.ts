import { spawn } from "node:child_process";

export const parseAdapterCommandTemplate = (template: string) => {
  const args: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (const ch of template) {
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) { args.push(current); current = ""; }
    } else current += ch;
  }
  if (quote) throw new Error("Browser adapter command contains an unterminated quote.");
  if (current) args.push(current);
  if (args.length === 0) throw new Error("Browser adapter command must include an executable.");
  return args;
};

const runAdapter = (command: string, args: string[], cwd?: string, timeoutMs?: number): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c: Buffer) => { stdout += c.toString("utf8"); });
    child.stderr.on("data", (c: Buffer) => { stderr += c.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve(stdout) : reject(new Error(`Browser adapter exited with ${code ?? "no code"}: ${stderr.trim()}`)));
  });

export const executeAdapterJson = async (input: {
  commandTemplate: string;
  replacements: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
}): Promise<unknown> => {
  const [command, ...args] = parseAdapterCommandTemplate(input.commandTemplate).map((arg) =>
    Object.entries(input.replacements).reduce((res, [k, v]) => res.replaceAll(k, v), arg));
  const stdout = await runAdapter(command, args, input.cwd, input.timeoutMs);
  try { return JSON.parse(stdout) as unknown; } catch { throw new Error("Browser adapter returned invalid JSON."); }
};

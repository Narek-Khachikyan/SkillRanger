import { spawn } from "node:child_process";

export const parseCommandTemplate = (template: string): string[] => {
  const args: string[] = [];
  let current = "", quote: string | undefined;
  for (const ch of template) {
    if (quote) { if (ch === quote) quote = undefined; else current += ch; }
    else if (ch === "\"" || ch === "'") quote = ch;
    else if (/\s/.test(ch)) { if (current) { args.push(current); current = ""; } }
    else current += ch;
  }
  if (quote) throw new Error("Command template contains an unterminated quote.");
  if (current) args.push(current);
  return args;
};

export const substituteCommandPlaceholders = (args: string[], values: Record<string, string>) =>
  args.map((arg) => Object.entries(values).reduce((res, [k, v]) => res.replaceAll(`{{${k}}}`, v), arg));

export const runProcess = (command: string, args: string[], options: { cwd?: string; timeoutMs?: number } = {}) => new Promise<{
  exitCode: number | null; signal: string | null; stdout: string; stderr: string; durationMs: number;
}>((resolve) => {
  const started = Date.now();
  const child = spawn(command, args, { cwd: options.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "", settled = false, timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (exitCode: number | null, signal: string | null, error?: string) => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    resolve({
      exitCode: timedOut ? null : exitCode,
      signal: timedOut ? signal ?? "SIGTERM" : signal,
      stdout, stderr: error === undefined ? stderr : `${stderr}${error}`, durationMs: Date.now() - started,
    });
  };
  child.stdout?.on("data", (c: Buffer) => { stdout += c.toString(); });
  child.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); });
  child.on("close", (code, signal) => finish(code, signal));
  child.on("error", (err) => finish(null, null, err.message));
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => { if (!settled) { timedOut = true; child.kill(); } }, options.timeoutMs);
  }
});

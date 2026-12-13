import path from "node:path";

const shellFence = /```(?:sh|bash|zsh|fish|shell|console|terminal|powershell)\b/i;
const shellPrompt = /^(?:[$#]|(?:bash|zsh|sh|fish|pwsh|powershell)[>$])\s+/i;
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=\S+$/;
const wrappers = new Set(["env", "sudo", "doas", "command", "builtin", "nohup", "time"]);
const wrapperOptsWithVal = new Set(["-u", "-g", "-h", "-p", "-C", "-T", "-R", "-D", "--user", "--group", "--host", "--prompt", "--chdir", "--unset", "-f", "-o"]);
const unambiguous = new Set([
  "echo", "printf", "eval", "exec", "unset", "cd", "ls", "rm", "cp", "mv", "mkdir", "rmdir", "touch", "ln", "chmod", "chown",
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "nc", "netcat", "ping", "dig", "nslookup",
  "perl", "php", "javac", "cargo", "rustc", "deno", "npx", "sh", "bash", "zsh", "fish", "dash", "ksh", "pwsh", "powershell",
  "ps", "kill", "pkill", "killall", "top", "lsof", "cat", "tee", "sed", "awk", "xargs", "grep", "rg", "tar", "zip", "unzip",
  "docker", "podman", "kubectl", "helm", "terraform", "ansible", "cmake", "gradle", "mvn", "tsc", "vite", "webpack", "rollup", "esbuild",
]);
const standalone = new Set(["whoami", "date", "uname", "uptime", "hostname", "id", "groups", "tty", "pwd", "printenv", "true", "false", "env"]);
const vcs = new Set(["git", "hg", "svn"]);
const vcsSubs = new Set(["add", "am", "apply", "bisect", "branch", "checkout", "clone", "commit", "diff", "fetch", "grep", "init", "log", "merge", "mv", "pull", "push", "rebase", "reset", "restore", "revert", "rm", "show", "status", "stash", "switch", "tag", "worktree"]);
const pkg = new Set(["npm", "pnpm", "yarn", "bun"]);
const pkgSubs = new Set(["add", "build", "ci", "create", "dev", "dlx", "exec", "init", "install", "link", "lint", "list", "ls", "pack", "publish", "remove", "run", "start", "test", "unlink", "uninstall", "update", "upgrade", "why"]);
const runtimes = new Set(["node", "python", "python2", "python3", "ruby", "go", "java"]);
const runtimeSubs: Record<string, Set<string>> = {
  node: new Set(["inspect"]),
  go: new Set(["build", "clean", "env", "fmt", "generate", "get", "install", "list", "mod", "run", "test", "tool", "version", "vet", "work"]),
};
const makeTargets = new Set(["all", "build", "clean", "dev", "install", "lint", "release", "test"]);
const homonyms = new Set(["source", ".", "install", "host", "export", "alias"]);
const scriptExt = /\.(?:sh|bash|zsh|fish|py|pyw|js|mjs|cjs|ts|tsx|rb|pl|php|ps1|bat|cmd|exe)$/i;
const explicitPath = /^(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])/;
const pathArg = /^(?:[A-Za-z]:[\\/]|\.{0,2}[\\/]|~[\\/])/;
const cmdToken = /^[A-Za-z0-9_.+/-]+$/;
const hostQuery = /^(?:(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}|localhost|(?:\d{1,3}\.){3}\d{1,3})$/i;

const exeName = (t: string) => path.posix.basename(t.replace(/\\/g, "/")).toLowerCase();
const hasFlag = (args: string[]) => args.some((t) => /^--?(?:[A-Za-z0-9]|$)/.test(t));
const hasPath = (args: string[]) => args.some((t) => pathArg.test(t));
const hasScript = (args: string[]) => args.some((t) => scriptExt.test(t));
const isKnownWord = (t: string) => {
  const e = exeName(t);
  return unambiguous.has(e) || standalone.has(e) || vcs.has(e) || pkg.has(e) || runtimes.has(e) || e === "make" || e === "find" || homonyms.has(e);
};

const unwrapCommand = (line: string) => {
  let text = line.trim();
  const prompted = shellPrompt.test(text);
  if (prompted) text = text.replace(shellPrompt, "");
  const tokens = text.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? [];
  let wrapped = false;
  for (let changed = true; changed && tokens.length > 0;) {
    changed = false;
    while (tokens[0] && assignment.test(tokens[0])) { tokens.shift(); wrapped = true; changed = true; }
    const w = tokens[0] ? exeName(tokens[0]) : "";
    if (!wrappers.has(w)) continue;
    if (w === "env" && (tokens.length === 1 || (!tokens[1]!.startsWith("-") && !assignment.test(tokens[1]!) && !explicitPath.test(tokens[1]!) && !scriptExt.test(tokens[1]!) && !isKnownWord(tokens[1]!)))) continue;
    tokens.shift();
    wrapped = true;
    while (tokens[0]?.startsWith("-")) {
      if (wrapperOptsWithVal.has(tokens.shift()!) && tokens.length > 0) tokens.shift();
    }
    changed = true;
  }
  return { tokens, prompted, wrapped };
};

const isStandalone = (e: string, args: string[], raw: string) => {
  if (!standalone.has(e)) return false;
  if (args.length === 0) return raw === raw.toLowerCase();
  if (hasFlag(args)) return true;
  if (e === "date") return args.some((t) => t.startsWith("+"));
  if (e === "hostname") return args.length === 1 && hostQuery.test(args[0]!);
  if (e === "id" || e === "groups") return args.length === 1 && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(args[0]!);
  if (e === "printenv") return args.every((t) => /^[A-Z_][A-Z0-9_]*$/.test(t));
  return e === "env" && args.some((t) => assignment.test(t));
};

const isHomonymOrAmbiguous = (e: string, args: string[]) => {
  const first = args[0]?.toLowerCase() ?? "";
  const fp = hasFlag(args) || hasPath(args);
  const fps = fp || hasScript(args);
  if (e === "source" || e === ".") return fps || (args.length === 1 && cmdToken.test(args[0]!));
  if (e === "install") return fps || (args.length === 2 && args.every((t) => cmdToken.test(t)));
  if (e === "host") return hasFlag(args) || (args.length === 1 && hostQuery.test(args[0]!));
  if (e === "export" || e === "alias") return hasFlag(args) || args.some((t) => assignment.test(t));
  if (vcs.has(e)) return fp || vcsSubs.has(first);
  if (pkg.has(e)) return fps || pkgSubs.has(first) || args.some((t) => /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/.test(t));
  if (runtimes.has(e)) return fps || (runtimeSubs[e]?.has(first) ?? false);
  if (e === "make") return fp || makeTargets.has(first) || (args.length === 1 && /^[A-Za-z0-9_.-]+$/.test(args[0]!)) || args.some((t) => assignment.test(t) || /[:/]/.test(t));
  return e === "find" && (fp || first === "." || first === "..");
};

export const containsProhibitedCommandLine = (value: string): boolean =>
  shellFence.test(value) || value.split(/\r?\n/).some((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    const { tokens, prompted, wrapped } = unwrapCommand(trimmed);
    const exeTok = tokens[0];
    if (!exeTok) return prompted || wrapped;
    const raw = path.posix.basename(exeTok.replace(/\\/g, "/"));
    const e = exeName(exeTok);
    const args = tokens.slice(1);
    return prompted || wrapped || explicitPath.test(exeTok) || scriptExt.test(exeTok)
      || (unambiguous.has(e) && raw === raw.toLowerCase())
      || isStandalone(e, args, raw) || isHomonymOrAmbiguous(e, args)
      || (cmdToken.test(exeTok) && (hasFlag(args) || hasPath(args) || hasScript(args)));
  });

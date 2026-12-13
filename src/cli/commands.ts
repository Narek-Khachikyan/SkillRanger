export type CliCommandDefinition = Readonly<{
  name: string;
  aliases?: readonly string[];
  description: string;
  usages: readonly string[];
  booleanOptions: readonly string[];
  valueOptions: readonly string[];
}>;

export type CliInvocation =
  | Readonly<{ kind: "help"; command?: CliCommandDefinition }>
  | Readonly<{ kind: "version" }>
  | Readonly<{ kind: "command"; command: string; positionals: string[]; flags: Record<string, string | boolean> }>;

const cmd = (
  name: string,
  description: string,
  usages: string | readonly string[],
  booleanOptions: readonly string[] = ["json"],
  valueOptions: readonly string[] = [],
  aliases?: readonly string[],
): CliCommandDefinition => Object.freeze({
  name,
  ...(aliases ? { aliases: Object.freeze([...aliases]) } : {}),
  description,
  usages: Object.freeze(typeof usages === "string" ? [usages] : [...usages]),
  booleanOptions: Object.freeze([...booleanOptions]),
  valueOptions: Object.freeze([...valueOptions]),
});

const runOpts = ["run"] as const;
const runSkillOpts = ["run", "skill"] as const;
const runStepOpts = ["run", "skill", "step"] as const;

export const cliCommandDefinitions = Object.freeze([
  cmd("task", "Prepare a universal SkillRanger task in direct CLI mode.",
    "task [project] --intent <text> [--target <agent>] [--capabilities <list>] [--strict] [--explain] [--json]",
    ["strict", "explain", "json", "store-intent", "confirm-store-intent"],
    ["intent", "target", "capabilities", "skill-inputs", "continuation-token", "answers"]),
  cmd("task:read", "Read the next mandatory or selected optional router instruction file.",
    "task:read [project] --router-run <id> --expected-read-revision <n> [--mandatory-next|--skill <id> --path <path>] [--json]",
    ["mandatory-next", "json"],
    ["router-run", "read-request-id", "expected-read-revision", "skill", "path"]),
  cmd("scan", "Inspect a project and print its detected stack and agent context.", "scan [project] [--json]"),
  cmd("domain:list", "List available SkillRanger domain packs.", "domain:list [--json]"),
  cmd("domain:inspect", "Inspect one SkillRanger domain pack.", "domain:inspect <domain-id> [--json]"),
  cmd("design:brief", "Create a structured frontend design brief.",
    "design:brief [project] [--states <state,...>] [--domain <name>] [--user <actor>] [--task <task>] [--surface <type>] [--action <action>] [--output <path>] [--json]",
    ["json"], ["states", "domain", "user", "task", "surface", "action", "output"]),
  cmd("design:recommend-recipe", "Recommend frontend recipes for a design brief.",
    "design:recommend-recipe --brief <path> [--json]", ["json"], ["brief"]),
  cmd("design:observe", "Run a browser observation adapter for a design brief.",
    "design:observe --brief <path> --base-url <url> --command <adapter> [--route </path>] [--output observations.json] [--project <path>] [--json]",
    ["json"], ["brief", "base-url", "command", "route", "output", "project"]),
  cmd("design:validate", "Validate a design brief and optional direction.",
    "design:validate --brief <path> [--direction <path>] [--json]", ["json"], ["brief", "direction"]),
  cmd("design:validate-source", "Validate frontend source files against design constraints.",
    "design:validate-source [project] --files <comma-separated-paths> [--semantic-tokens] [--json]",
    ["semantic-tokens", "json"], ["files"]),
  cmd("design:verify", "Verify design artifacts and browser observations.",
    "design:verify --brief <path> --direction <path> [--observations <path>] [--capabilities browser,screenshots] [--iteration <n>] [--json]",
    ["json"], ["brief", "direction", "observations", "capabilities", "iteration"]),
  cmd("design:repair", "Create a bounded repair request from a verification report.",
    "design:repair --report <path> [--max-iterations <n>] [--json]", ["json"], ["report", "max-iterations"]),
  cmd("design:compile", "Compile validated design artifacts into a design file.",
    "design:compile --brief <path> --direction <path> [--report <path>] [--output <path>] [--json]",
    ["json"], ["brief", "direction", "report", "output"]),
  cmd("recommend", "Recommend skills for a project and intent.",
    "recommend [project] [--target codex|claude-code|opencode|cursor|gemini-cli] [--intent \"...\"] [--capabilities browser,screenshots] [--lane <lane>] [--limit-per-lane <n>] [--explain] [--json]",
    ["explain", "json"], ["target", "intent", "capabilities", "lane", "limit-per-lane"]),
  cmd("run:start", "Start a persisted skill lifecycle run.",
    "run:start [project] --target <agent> --domain <id> --intent <text> [--strict --inputs <path> --capabilities <list>] [--brief <path>] [--store-intent] [--json]",
    ["strict", "store-intent", "json"], ["target", "domain", "intent", "inputs", "capabilities", "brief"]),
  cmd("run:record-read", "Record that a selected lifecycle skill was read.", "run:record-read [project] --run <id> --skill <id> [--json]", ["json"], runSkillOpts),
  cmd("run:resolve-clarifications", "Resolve required lifecycle clarification questions.", "run:resolve-clarifications [project] --run <id> --answers <json-path> [--json]", ["json"], ["run", "answers"]),
  cmd("run:begin", "Begin execution of a prepared lifecycle run.", "run:begin [project] --run <id> [--json]", ["json"], runOpts),
  cmd("run:complete", "Complete implementation for a lifecycle run.", "run:complete [project] --run <id> --status implemented|failed|blocked [--artifacts name=path,...] [--json]", ["json"], ["run", "status", "artifacts"]),
  cmd("run:verify", "Verify a completed lifecycle run.", "run:verify [project] --run <id> --report <path> [--json]", ["json"], ["run", "report"]),
  cmd("run:inspect", "Inspect a persisted lifecycle run.", "run:inspect [project] --run <id> [--json]", ["json"], runOpts),
  cmd("run:read-next", "Read the next required strict skill content chunk.", "run:read-next [project] --run <id> --skill <id> [--json]", ["json"], runSkillOpts),
  cmd("run:step:begin", "Begin the next strict lifecycle step.", "run:step:begin [project] --run <id> --skill <id> --step <canonical-id> [--json]", ["json"], runStepOpts),
  cmd("run:evidence:add", "Add immutable evidence to an active strict lifecycle step.",
    "run:evidence:add [project] --run <id> --skill <id> --step <id> --kind <kind> --path <path> [--rules <ids>] [--validated-as <schema>] [--json]",
    ["json"], ["run", "skill", "step", "kind", "path", "rules", "validated-as"]),
  cmd("run:step:complete", "Complete an active strict lifecycle step.", "run:step:complete [project] --run <id> --skill <id> --step <canonical-id> [--json]", ["json"], runStepOpts),
  cmd("run:skill:verify", "Verify one strict lifecycle skill ledger.", "run:skill:verify [project] --run <id> --skill <id> [--json]", ["json"], runSkillOpts),
  cmd("run:finalize", "Finalize a strict lifecycle run.", "run:finalize [project] --run <id> [--json]", ["json"], runOpts),
  cmd("setup", "Interactively or explicitly install a recommended skill set.",
    "setup [project] [--target codex[,claude-code,opencode,cursor,gemini-cli]] [--intent \"...\"] [--scope repo|user] [--copy] [--yes] [--no-agent-context] [--lane <lane>] [--limit-per-lane <n>]",
    ["copy", "yes", "no-agent-context"], ["target", "intent", "scope", "lane", "limit-per-lane"]),
  cmd("audit", "Audit one registry skill package.", "audit <skill-id> [--json]"),
  cmd("validate:registry", "Validate the local skill registry.", "validate:registry [--json]"),
  cmd("audit:registry", "Audit every skill in the local registry.", "audit:registry [--json]"),
  cmd("lint:skills", "Lint all skill packages in the local registry.", "lint:skills [--json]"),
  cmd("publish:check", "Run registry validation and audit publication gates.", "publish:check [--json]"),
  cmd("bundle:craft", "Validate the frontend craft catalog and bundle it into the visual-design-polish skill package references/ directory.", "bundle:craft [--json]"),
  cmd("release:validate", "Validate the 0.6.0 frontend release artifact contract and deterministic assets.", "release:validate [--json]"),
  cmd("release:certify", "Assemble retained visual and matched-baseline evidence into a release verdict.",
    "release:certify --visual-candidates <path> --visual-plan <path> --visual-results <path> --visual-report <path> --review-package <path> --private-mapping <path> --capability-record <path> --human-review <path,path> --baseline-evidence <path> --output <path> [options] [--json]",
    ["json"], ["visual-candidates", "visual-plan", "visual-results", "visual-report", "review-package", "private-mapping", "capability-record", "human-review", "baseline-evidence", "output"]),
  cmd("eval:visual", "Plan, run, review, aggregate, or calibrate the visual benchmark.",
    "eval:visual --plan|--run|--prepare-review|--aggregate|--calibrate [options] [--json]",
    ["plan", "run", "prepare-review", "aggregate", "calibrate", "dry-run", "resume", "json"],
    ["suite", "candidates", "output", "command", "artifacts", "project", "timeout", "plan-file", "results", "public-review-output", "private-mapping-output", "review-package", "private-mapping", "human-review", "report", "candidate"]),
  cmd("eval:frontend", "Inspect, run, or verify the frontend evaluation suite.",
    [
      "eval:frontend [--suite <path>] [--locale en|ru|all] [--json]",
      "eval:frontend --run-tasks --skill-slice <id> --repetitions <n> [--baselines without-skill,old-skill,current-skill] [--timeout <ms>] [--json]",
      "eval:frontend --verify-task-evidence <path> --summarize-variance [--json]",
      "eval:frontend --run-routing --project <path> [--target codex] [--suite <path>] [--locale en|ru|all] [--json]",
      "eval:frontend --verify-task-evidence <path> [--suite <path>] [--json]",
      "eval:frontend --verify-pairwise-review <path> [--suite <path>] [--json]",
    ],
    ["json", "run-tasks", "summarize-variance", "run-routing", "dry-run", "resume"],
    ["suite", "locale", "skill-slice", "repetitions", "baselines", "timeout", "verify-task-evidence", "project", "target", "verify-pairwise-review", "command", "output", "filter", "baseline-fixture-metadata"]),
  cmd("install", "Plan or apply installation of one registry skill.",
    "install <skill-id> --project <path> [--target codex|claude-code|opencode|cursor|gemini-cli] [--scope repo|user] [--copy] [--dry-run] [--yes] [--json]",
    ["copy", "dry-run", "yes", "json"], ["project", "target", "scope"]),
  cmd("installed", "List skills installed for a project.",
    "installed [project] [--project <path>] [--verify] [--json]", ["json", "verify"], ["project"], ["list-installed"]),
  cmd("verify", "Verify lockfile and file integrity for installed skills.",
    "verify [project] [--project <path>] [--skill <skill-id>] [--target <agent>] [--json]", ["json"], ["project", "skill", "target"]),
  cmd("uninstall", "Safely remove an installed skill package and update the lockfile.",
    "uninstall <skill-id> [--project <path>] [--target codex|claude-code|opencode|cursor|gemini-cli] [--scope repo|user] [--yes] [--json]",
    ["yes", "json"], ["project", "target", "scope"]),
  cmd("mcp", "Start the SkillRanger stdio MCP server.", "mcp", []),
  cmd("doctor", "Print SkillRanger runtime and registry diagnostics.", "doctor", []),
]);

const byName = new Map<string, CliCommandDefinition>();
for (const definition of cliCommandDefinitions) {
  byName.set(definition.name, definition);
  for (const alias of definition.aliases ?? []) byName.set(alias, definition);
}

const resolveCommand = (name: string) => {
  const definition = byName.get(name);
  if (!definition) throw new Error(`Unknown command: ${name}`);
  return definition;
};

export const parseCliInvocation = (argv: string[]): CliInvocation => {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") return { kind: "help" };
  if (argv[0] === "help") return argv[1] ? { kind: "help", command: resolveCommand(argv[1]) } : { kind: "help" };
  if (argv.length === 1 && argv[0] === "--version") return { kind: "version" };

  const definition = resolveCommand(argv[0]);
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) return { kind: "help", command: definition };

  const booleanOptions = new Set(definition.booleanOptions);
  const valueOptions = new Set(definition.valueOptions);
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg.startsWith("-") && !arg.startsWith("--")) throw new Error(`Unknown option for ${definition.name}: ${arg}`);
    if (!arg.startsWith("--")) { positionals.push(arg); continue; }

    const key = arg.slice(2);
    if (!booleanOptions.has(key) && !valueOptions.has(key)) throw new Error(`Unknown option for ${definition.name}: ${arg}`);
    if (booleanOptions.has(key)) { flags[key] = true; continue; }

    const next = rest[i + 1];
    if (!next || next.startsWith("-")) flags[key] = true;
    else { flags[key] = next; i += 1; }
  }
  return { kind: "command", command: definition.name, positionals, flags };
};

export const renderRootHelp = () => [
  "skillranger",
  "",
  "Usage:",
  ...cliCommandDefinitions.flatMap((d) => d.usages.map((u) => `  skillranger ${u}`)),
  "",
  "Global options:",
  "  -h, --help  Show help",
  "  --version   Show version",
].join("\n");

export const renderCommandHelp = (definition: CliCommandDefinition) => [
  `skillranger ${definition.name}`,
  "",
  definition.description,
  "",
  "Usage:",
  ...definition.usages.map((u) => `  skillranger ${u}`),
  "",
  "Options:",
  ...definition.booleanOptions.map((o) => `  --${o}`),
  ...definition.valueOptions.map((o) => `  --${o} <value>`),
  "  -h, --help",
].join("\n");

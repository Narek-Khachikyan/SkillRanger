# SkillRanger Architecture (Agent Guide)

Navigation-level layout and execution flows. For a live module graph, exports, CLI commands, MCP tools, and test coverage, run `pnpm map` (or `pnpm map <module>`). Deep dive: [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md).

## Repository map

| Path | Responsibility |
| :--- | :--- |
| `src/cli/` | CLI entry (`index.ts`), command schema (`commands.ts`), dispatcher (`dispatch.ts`), shared helpers (`helpers.ts`), sub-handlers (`task.ts`, `runs.ts`, `design.ts`, `setup.ts`, `eval-frontend.ts`, `visual-eval.ts`, `release.ts`) |
| `src/mcp/` | stdio JSON-RPC server, protocol, tool registry; `tools/` holds the tool groups |
| `src/router/` | Universal task router: trigger, vocabulary, analyzer, resolver, composer, catalog, store, reader, pipeline, runtime bridge |
| `src/runtime/` | `skill-run/` = lifecycle v1, `strict/` = strict v2, plus shared `run-lock.ts`, `run-store.ts`, `persisted-run.ts`, `verification.ts` |
| `src/registry/` | Loads and validates `registry/`; computes skill checksums |
| `src/scanner/` | Project fingerprinting + pluggable signal providers |
| `src/recommender/` | Feature vectors, scoring, lane grouping |
| `src/installers/` | Agent targets, install/uninstall/verify, managed `AGENTS.md` block |
| `src/audit/` | Static safety audit of skill packages |
| `src/lockfile/` | `skillranger.lock.json` read/write under a lock |
| `src/config/` | `skillranger.config.json` defaults, validation, digest |
| `src/domains/` | Domain-pack contract + registry; bundled packs: `frontend/`, `backend/`, `core/` |
| `src/evals/` | `frontend.ts`, `backend.ts`, `router/`, `visual/` eval harnesses |
| `registry/` | Data: `frontend.*`, `backend.*`, `core.*` skill packages + shared contracts |
| `domains/` | Data for `frontend/`, `backend/`, and `core/`: domain manifests, routing vocabularies, schemas, rules, recipes |
| `schemas/` | Published JSON Schemas |
| `evals/` | Frozen eval suites and briefs (`frontend/`, `backend/`, `router/`) |
| `fixtures/` | Real project fixtures (`next-react-ts`, `vite-react-ts`, `backend-node`, `malicious-skill`) |
| `scripts/` | Dev/CI scripts (`check-syntax.mjs`, `repo-map.mjs`, `package-smoke.mjs`) |
| `tests/` | Test suites, including `repo-hygiene.test.ts` (architecture boundaries, `.ts` imports, zero deps, agent-doc links) |
| `docs/` | See "Internal docs by area" in the root `AGENTS.md` |

## Architecture

The CLI parser, the JSON-RPC layer, and the JSON-Schema validator are all hand-written (zero
runtime dependencies). Two surfaces (CLI and MCP) call the same core services — never duplicate
logic in one.

```mermaid
graph TD
  CLI["src/cli/"] --> ROUTER["src/router/"]
  MCP["src/mcp/"] --> ROUTER
  CLI --> RUNTIME["src/runtime/"]
  MCP --> RUNTIME
  CLI --> INST["src/installers/"]
  MCP --> INST
  ROUTER --> RUNTIME
  ROUTER --> REC["src/recommender/"]
  INST --> AUDIT["src/audit/"]
  AUDIT --> REG["src/registry/"]
  REC --> SCAN["src/scanner/"]
  SCAN --> LEAF["src/types.ts · src/paths.ts"]
  REG --> LEAF
  DOM["src/domains/"] -.registers into.-> SCAN
  DOM -.registers into.-> ROUTER
```

Dependencies point one way (enforced by `tests/repo-hygiene.test.ts`):
- `src/runtime/` does not import `src/router/` (only `src/runtime/strict/service.ts` references `src/router/metadata.ts` and `import type` from `src/router/types.ts`).
- `src/cli/index.ts` reaches `src/mcp/server.ts` through a single lazy `import()` for the `mcp` command.
- `src/mcp/` never imports `src/cli/`.

## Core execution flows

- **CLI** — `parseCliInvocation` (`src/cli/commands.ts`) → `run()` in `src/cli/index.ts` (fast path
  for `--help`, `--version`, and `mcp`) → lazy `dispatchCliCommand` (`src/cli/dispatch.ts`), which
  offers the invocation to `handleVisualEvalCommand`, `handleReleaseCommand`, `handleTaskCliCommand`,
  `handleRunCliCommand`, and `handleDesignCliCommand` in order, then dispatches remaining commands
  (`setup` in `src/cli/setup.ts`, `eval:frontend` in `src/cli/eval-frontend.ts`, and core commands).
- **MCP** — newline-delimited JSON-RPC 2.0 over stdio, protocol `2025-06-18`, no SDK.
  `src/mcp/server.ts` → `src/mcp/protocol.ts` → `callMcpTool` in `src/mcp/tools.ts`.
- **Router** — `prepareTask` (`src/router/prepare.ts`): config → trigger → scan + packs + registry →
  per-skill metadata → routing context → `runRoutingPipeline` (`src/router/pipeline.ts`) →
  source snapshots → runtime run → journaled write to `.skillranger/runs/router/`. The runtime
  adapters — lifecycle payload construction, runtime-store dispatch, and the mandatory-read bridge —
  live in `src/router/runtime-bridge.ts`, consumed through `createRouterRuntimeBridge`.
- **Runtime** — a prepared run is either lifecycle v1 (`src/runtime/skill-run/`) or strict v2
  (`src/runtime/strict/`). Skill instructions are then served in inventory order through
  `src/router/reader.ts`, which bridges each completed read into the runtime ledger.

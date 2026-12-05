# SmileWork

[![npm version](https://img.shields.io/npm/v/smilework)](https://www.npmjs.com/package/smilework)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Bun >= 1.3.0](https://img.shields.io/badge/bun-%3E%3D1.3.0-black)](https://bun.sh)
[![llms.txt](https://img.shields.io/badge/llms.txt-enabled-0f766e)](llms.txt)

English | [繁體中文](README.zh-TW.md) | [简体中文](README.zh-CN.md) | [llms.txt](llms.txt)

**Local-first Model Context Protocol (MCP) server for multi-agent coding orchestration, verification gates, swarm leases, telemetry scorecards, and shared knowledge.**

SmileWork connects over stdio to AI coding hosts such as Claude Code, OpenCode, Codex, Pi, and WorkBee so that work items, server-issued test evidence, versioned knowledge, run telemetry, and multi-host transcript indexes for the same project live in a single SQLite database (`~/.smilework/`). The server makes zero LLM calls and zero network requests.

The current version is 0.5.0. Install it globally with `bun add -g smilework` and run `smilework`, or run it directly from source.

## What it provides

- 21 MCP tools across six domains: work, verification, status, signals, knowledge, and transcripts.
- Three tool profiles: `worker` (12), `curator` (15), and `full` (21).
- Work lifecycle: create, claim, submit for review, and complete. `in_progress -> review` is the review submission step for medium- and high-risk work, requiring passing `verify_run` evidence on the current workspace and passing diff hygiene and `scopePaths` checks. `work_complete` applies the same fresh-evidence and diff checks to medium- and high-risk work while keeping low-risk work lightweight. High-risk work also requires a non-owner `approve`. Once claimed, other agents must use `takeover` or `handoff` to modify an `in_progress` item. Work items can record `worktreePath` and `branchName`; after leaving `open`, `acceptance` criteria are frozen and changes require an `acceptance-change` ruling.
- Repro chain and loop breaker: `workType: "bugfix"` enables `requireRepro` by default on creation; review submission and completion require server-issued evidence showing the same command first failed and then passed after code edits, unless exempted with a `repro-override` ruling. `verify_run` transitions an item to `blocked` after 3 consecutive failures with the same error signature across file edits, or when `maxVerifyAttempts` is reached.
- Parallel dispatch: `work_ready` annotates each ready item with `scopeConflicts` showing `scopePaths` intersections against `in_progress` items in the same project, supports `excludeConflicting` and `disjointBatch` for mutually non-overlapping batches, and surfaces timed-out leases in `expiredLeases`. `work_update` supports `workerSessionId` and `leaseTtlSeconds` (`1`–`86400`s) for `takeover` recovery.
- Cross-agent continuity: `work_create` records the git `HEAD` as `baseCommit`, and the brief includes `git diff <baseCommit>`. `work_update` records handoffs via `evidence.kind=handoff` and decisions via `kind=ruling`, both visible to the next agent taking over.
- Non-git projects: project identity is derived from the canonicalized absolute path, reusing the original `projectId` if legacy `.ultrawork/tasks.json` exists. After creating work in `X`, opening from `X/plugins` resolves back to the same project; `/` and system temp roots do not create path-based projects. Directories such as `Test-Server-Folia` work without extra setup.
- Server-side verification: `verify_run` only runs allowlisted runners (`bun`, `npm`, `pytest`, `cargo`, `gradle`, `swift`) or the project `script` runner (`scripts/{verify,check,test}.sh`, no args, no shell). Full output is written to `outputPath`, while the response returns a compact tail and error highlights. Evidence attaches a git workspace `treeFingerprint` to detect file edits after verification.
- Verification contracts: projects can declare path-linked verification in `.smilework/verify-contracts.json` (version 1). When modified files or `scopePaths` match, review submission and completion require matching passing server-issued evidence. Contracts may only use allowlisted runners, scripts, and args, fail closed on invalid configs, and can be exempted with a `contract-override` ruling. See [Verification contracts](docs/verify-contracts.md) for the format.
- Knowledge: pre-write checks, versioning, history, revert, retire, and promote. Knowledge items can declare `scopePaths`; `work_get` automatically includes matching `decision` / `pitfall` entries in the brief and records a `brief_hit` event. `status` and the consolidation prompt surface aging knowledge and low-effectiveness rule candidates for the curator to decide without auto-retiring anything.
- Signals: record corrections, failures, fixes, review rejections, and lessons.
- Transcripts: index conversation logs from Claude Code, Codex, OpenCode, and Pi for search and reading.
- SmileWork Studio: run `bun run ui` from source to start a local board bound to `127.0.0.1` with WebSocket live updates for work, knowledge, signals, telemetry, and the transcript index. Displays Swarm Live multi-session activity (`workerSessionId`, `worktreePath`, lease countdowns), dual-perspective Worker/Orchestrator **Scorecard** analytics with drill-down, Markdown editing and preview for knowledge, and mobile/tablet layouts.
- Export and import: export legacy `.ultrawork/` data to `smilework-export` v1 and import it into the local database.
- MCP resources and prompts: work board, single work item, knowledge index, plus `brief`, `review`, and `consolidate` prompts.

## Requirements

- Bun 1.3 or later
- A project directory (either a git repository or a plain directory; work items bind to the project root)

## Install

Install globally from npm:

```sh
bun add -g smilework
smilework --help
```

When developing from source:

```sh
bun install
bun run typecheck
bun test
bun run build
```

View CLI help:

```sh
bun run src/cli/index.ts --help
```

Check the environment:

```sh
bun run src/cli/index.ts doctor --json
```

`doctor` only reads existing state. When the database or transcript index does not exist yet, it reports warnings and next steps without writing any data.

## Connect a host

Set the shared environment variables first:

```sh
export SMILEWORK_ACTOR=my-agent
export SMILEWORK_MODEL=my-model
export SMILEWORK_PROFILE=worker
```

`SMILEWORK_ACTOR` and `SMILEWORK_MODEL` are recorded on work items, evidence, and event logs. `SMILEWORK_PROFILE` selects the tool list and defaults to `worker` when unset. `SMILEWORK_PROJECT` can specify the project root; when omitted, SmileWork walks up from the process working directory to find a git root, or `.ultrawork/tasks.json` for non-git directories, falling back to the current directory path.

### Configuration examples

Claude Code project `.mcp.json`:

```json
{
  "mcpServers": {
    "smilework": {
      "command": "/Users/you/.bun/bin/bun",
      "args": ["/Users/you/src/SmileWork/src/cli/index.ts", "mcp"],
      "env": {
        "SMILEWORK_PROFILE": "worker",
        "SMILEWORK_ACTOR": "claude-code",
        "SMILEWORK_MODEL": "claude-sonnet-4-5",
        "SMILEWORK_PROJECT": "/Users/you/src/your-project"
      }
    }
  }
}
```

OpenCode `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "smilework": {
      "type": "local",
      "command": ["/Users/you/.bun/bin/bun", "/Users/you/src/SmileWork/src/cli/index.ts", "mcp"],
      "enabled": true,
      "environment": {
        "SMILEWORK_PROFILE": "worker",
        "SMILEWORK_ACTOR": "opencode",
        "SMILEWORK_MODEL": "your-model",
        "SMILEWORK_PROJECT": "/Users/you/src/your-project"
      }
    }
  }
}
```

Codex `~/.codex/config.toml`:

```toml
[mcp_servers.smilework]
command = "/Users/you/.bun/bin/bun"
args = ["/Users/you/src/SmileWork/src/cli/index.ts", "mcp"]
cwd = "/Users/you/src/your-project"
env = { SMILEWORK_PROFILE = "worker", SMILEWORK_ACTOR = "codex", SMILEWORK_MODEL = "your-model", SMILEWORK_PROJECT = "/Users/you/src/your-project" }
```

Pi `~/.pi/agent/mcp.json` (or `.pi/mcp.json` at the project level):

```json
{
  "mcpServers": {
    "smilework": {
      "command": "/Users/you/.bun/bin/bun",
      "args": ["/Users/you/src/SmileWork/src/cli/index.ts", "mcp"],
      "env": {
        "SMILEWORK_PROFILE": "worker",
        "SMILEWORK_ACTOR": "pi",
        "SMILEWORK_MODEL": "your-model",
        "SMILEWORK_PROJECT": "/Users/you/src/your-project"
      }
    }
  }
}
```

For a curator agent, use the same command with `SMILEWORK_PROFILE` set to `curator` and a separate server name (such as `smilework-curator`) so it does not collide with worker agents. Full setup guides for all four hosts:

- [Claude Code](docs/hosts/claude-code.md)
- [OpenCode](docs/hosts/opencode.md)
- [Codex](docs/hosts/codex.md)
- [Pi](docs/hosts/pi.md)
- [Curator](docs/hosts/curator.md)
- [WorkBee](docs/hosts/workbee.md)
- [Shared configuration and profiles](docs/hosts/README.md)

## Workflow

Once connected, have the agent call the tools in order:

1. `work_create`: create a work item with `title`, `objective`, `acceptance`, and `risk`. Set `risk: "high"` for high-risk work. `workType: "bugfix"` enables `requireRepro` by default on creation; you can also set `requireRepro` and `maxVerifyAttempts` explicitly. Creation records the current git `HEAD` so briefs can use `git diff <baseCommit>` to inspect the change. After the branch advances onto a new upstream, call `work_update` with `refreshBaseCommit: true` so the server advances the baseline to the merge-base with the trusted upstream; arbitrary commits are not accepted.
2. `work_update`: set `status` to `in_progress`, which assigns `owner` to the caller. Human-provided evidence can be attached here via `evidence`: `evidence.kind=handoff` records a handoff (`details` holds `currentState`, `decisions`, `nextSteps`, `unverified`), and `kind=ruling` records a decision (`decision`, `rationale`, `costIfWrong`). If working in a dedicated worktree, set `worktreePath` and `branchName`. After leaving `open`, `acceptance` criteria are frozen and changes require a ruling containing `acceptance-change`. For medium- and high-risk work, once edits are done, call `work_update` to set `status` to `review`, which requires passing server-issued evidence on the current workspace as well as passing diff hygiene and `scopePaths` checks.
3. `verify_run`: specify `workId`, `runner`, and `script` so the server runs verification and creates server-issued evidence. For example, `runner: "bun"` with `script: "test"`, or `runner: "script"` with `script: "verify"` to run the project's `scripts/verify.sh`. Full output is saved at `outputPath`, and the response returns the tail and error highlights. When the project declares verification contracts, any matching changes must have the required checks run first. For items requiring a repro chain, record a failing run before fixing the code.
4. `work_review`: used for high-risk work or when independent review is needed. A non-owner reviewer records `approve`, `concerns`, or `reject`. High-risk work requires a non-owner `approve`; when the caller is the owner, passing the `reviewer` parameter cannot impersonate another reviewer.
5. `work_complete`: report each acceptance criterion, attaching `evidenceIds` for items with `met: true`. Medium- and high-risk work re-checks fresh server-issued evidence and diff hygiene; verification contracts are also enforced if declared. High-risk work must be in `review` status with a non-owner `approve`. Low-risk work stays lightweight and can complete directly from `in_progress`. Missing acceptance results, evidence, or unfinished dependencies cause completion to fail with the reason.

When running multiple write-capable agents, give each agent its own dedicated worktree and run verification, review submission, and completion inside that worktree; do not submit separate child items for review when sharing a worktree. See [the host guide](docs/hosts/README.md#平行代理與-worktree) for full rules on parallel agents, worktrees, and long-running verifications.

After completion, read the item back with `work_get` to confirm `status` is `done`, `resolution` is `completed`, and all evidence is recorded.

## CLI

The table below uses the installed `smilework` binary. When running from source, replace `smilework` with `bun run src/cli/index.ts`.

| Command | Purpose |
| --- | --- |
| `smilework mcp` | Start the MCP stdio server. |
| `smilework doctor [--json]` | Check configuration, database, project resolution, actor, skill links, and transcript index. |
| `smilework project list` | List registered projects; pass `--project` to register a path first. |
| `smilework project relink` | Relink a moved project using `--id` or `--from`. |
| `smilework hooks install [--project <path>] [--force] [--prepare-commit-msg]` | Install the optional git `pre-commit` check that blocks commits containing registered IDs. Adding `--prepare-commit-msg` (opt-in, **disabled by default**) also installs a hook that appends `SmileWork-Id: <workId>` as a commit trailer. |
| `smilework hooks uninstall` | Remove hooks installed by SmileWork (`pre-commit` and `prepare-commit-msg`) without touching other hooks. |
| `smilework hooks status` | Show installation status for both `pre-commit` and `prepare-commit-msg`. |
| `smilework hooks check` | Check staged changes for registered IDs. |
| `smilework transcripts status` | Show transcript index status. |
| `smilework transcripts index` | Build or incrementally update the index; pass `--rebuild` to clear and rebuild. |
| `smilework telemetry ingest [--json]` | Incrementally ingest WorkBee's `telemetry.jsonl` into local SQLite (idempotent, read-only source). |
| `smilework score --role worker\|orchestrator [...]` | Compute deterministic Worker or Orchestrator scorecards (`--project`, `--since`, `--group-by`, `--compare-prefix`, `--json`). |
| `smilework link` | Link user-level or project-level skills into host skill directories; use `--host all\|claude\|pi` to select hosts. |
| `smilework export` | Export `smilework-export` v1 from the local database. |
| `smilework export-v3` | Export legacy `.ultrawork/` data to `smilework-export` v1. |
| `smilework import` | Import `smilework-export` v1 into the local database; pass `--dry-run` to validate without writing. |
| `smilework usage record` | Record a tool or knowledge usage event. |

Every subcommand supports `--help`.

> **Note on `prepare-commit-msg` trailer hook**: The `SmileWork-Id` commit trailer hook is **opt-in and disabled by default**. Only pass `--prepare-commit-msg` to `smilework hooks install` when you want commits on a branch with a single `in_progress` work item to receive a `SmileWork-Id: <workId>` trailer automatically. If your project or team rules prohibit writing work IDs into commit messages, leave `--prepare-commit-msg` disabled (do not pass the flag; if previously enabled, run `smilework hooks uninstall` and reinstall without `--prepare-commit-msg`).

## Studio

SmileWork Studio currently starts from source:

```sh
bun run ui
```

It listens on `http://127.0.0.1:4173` by default, reading from the same `~/.smilework/` database. Set `SMILEWORK_UI_PORT` to change the port. `bun run ui:dev` starts Vite in development mode (with API and WebSocket backend), and `bun run ui:build` builds only the frontend. The server binds only to loopback and is not exposed externally; the npm package does not include `apps/web`.

Studio includes:
- **Swarm Live monitoring**: expands each active agent to show concurrent worker sessions (`workerSessionId`), shortened `worktreePath`, and live lease countdowns or expiry alerts.
- **Scorecard workspace**: switches between Worker and Orchestrator views with time-window, project, group-by, and Worker A/B prompt-prefix filters, plus slice drill-down to problem work IDs, `run_telemetry` execution details, and transcripts.
- **Background telemetry ingestion**: while clients are connected, the backend automatically watches and incrementally ingests `<workbeeDataDir>/telemetry.jsonl` (silently skipping when an external drive or directory is not mounted).

## Data location

| Path | Contents |
| --- | --- |
| `~/.smilework/smilework.db` | Projects, work items, events, evidence, signals, knowledge, and usage. |
| `~/.smilework/knowledge-store/` | File snapshots of knowledge items and skills. |
| `~/.smilework/evidence/` | Full output files from `verify_run`. |
| `~/.smilework/transcripts.db` | Transcript index. |
| `~/.smilework/config.jsonc` | User-level profile and disabled tools configuration. |

`SMILEWORK_HOME` overrides the entire data directory. When multiple hosts share the same database, SQLite opens in WAL mode with `busy_timeout` configured; heavy concurrent writes may still encounter contention and can simply be retried.

## Docs

- [LLM-friendly project summary (llms.txt)](llms.txt)
- [Documentation index](docs/README.md)
- [Host configuration](docs/hosts/README.md)
- [Verification contracts](docs/verify-contracts.md)
- [Export format v1](docs/export-format-v1.md)

## Development

```sh
bun install
bun test
bun run typecheck
bun run build
```

- Tests run with `bun test`; type checking runs with `tsc --noEmit`.
- `bun.lock` is tracked in git; do not edit it by hand.
- Research notes and spikes belong in `.ultrawork/research/` and are not tracked in git.

## Current limitations

- MCP itself only provides stdio transport; SmileWork Studio is a local HTTP/WebSocket board, not an MCP transport.
- Tool counts for the three profiles are fixed at 12, 15, and 21; project-level config can only disable tools and cannot change the profile. The `worker` `tools/list` payload stays within 3,000 tokens.
- No cloud sync and no LLM calls inside the server.
- `smilework-export` v1 does not include knowledge `scopePaths` yet; after export and import, it becomes an empty array.
- `baseCommit` is stored in the database and creation events, but the export format's work record does not have a dedicated field for it.
- Pi session slugs cannot be losslessly reconstructed when paths contain hyphens; the indexer prefers `cwd` stored inside the session log.
- The `script` runner only executes the fixed `scripts/{verify,check,test}.sh` paths, without preventing agents from editing the script itself; any edits appear in diff and scope checks.
- Untracked files left behind by tests affect `treeFingerprint`; clean them up and re-run verification so evidence matches the current workspace.

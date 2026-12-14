# pi-backlog-chain

A [Pi](https://pi.dev) extension that works through a backlog of specs with dependencies, autonomously and for hours. It picks the next ready items, runs them in a fresh session, has the result checked by an independent reviewer and commits it. When an item needs the operator, its dependents are parked and the chain keeps going with everything else.

> [!WARNING]
> **Early development: not usable unattended yet.** `pi --chain` already runs batches of items in fresh sessions with the `direct` executor, but the extension does not yet run the tests, review the work or commit it: an item the session reports as done is accepted as is. See [Status](#status).

## How it works

- **Specs are the backlog.** Each item is a Markdown file in `docs/specs/` with optional YAML frontmatter: size, code area, mode, priority, dependencies.
- **The extension owns the state.** Item states live in `.pi/chain/state.json`, written only by the extension. `backlog.md` is a generated, read-only view.
- **Adaptive batches.** Each session takes the highest-priority ready item and adds others from the same area and mode, within a point budget.
- **Fresh context.** Every batch runs in a new Pi session.
- **Whoever implements does not self-certify.** The extension runs the tests itself and starts a separate, read-only Pi process as the final reviewer. Accepted items get one commit each.
- **Parking instead of stopping.** Items that are failed, invalid or waiting for the operator park their dependents. The rest of the queue keeps going.
- **Analyst in parallel.** `pi --analyst` opens a session that can read the code and write specs but nothing else, so you can add items while the chain runs.
- **Pluggable execution.** Work is done through [pi-subagents](https://github.com/nicobailon/pi-subagents) when it is installed, or directly by the chain session otherwise.

## Status

| Area | State |
| --- | --- |
| `--chain` and `--analyst` flags, terminal title | Done |
| `.pi/chain.json` loading, validation and defaults at session start | Done |
| File layer: specs and `state.json` loading, atomic writes, `backlog.md` regeneration at session start | Done |
| Batch selection and session cycle (one fresh session per batch, `chain_report`) | Done |
| `direct` executor | Done |
| Interactive setup and `/chain-setup` | Planned |
| Verification by the extension (tests, final reviewer) and one commit per item | Planned |
| `pi-subagents` executor | Planned |
| Analyst tools and restrictions | Planned |
| Listening mode, lock, control commands | Planned |
| Retries, quota handling, watchdog, tmux launcher | Planned |
| JSONL logs, `/chain-log`, `/chain-digest` | Planned |

## Requirements

- [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`)
- Node.js 22.19 or later
- Optional: [pi-subagents](https://github.com/nicobailon/pi-subagents), used as the execution backend when available

## Installation

The package is not on npm yet. Install it from GitHub:

```bash
pi install git:github.com/alexidro/pi-backlog-chain
```

Add `-l` to install it only for the current project. To try it once without installing it, use `pi -e git:github.com/alexidro/pi-backlog-chain`.

## Usage

```bash
pi --chain     # run the chain on the current project's backlog
pi --analyst   # analysis session that can only write specs
```

At session start, both flags load `.pi/chain.json`, the specs in `specsDir` and `.pi/chain/state.json`, then regenerate `backlog.md`. Problems are reported to the operator (a notification, or stderr without UI):

- An invalid `.pi/chain.json` or `state.json` stops the chain and nothing is written; the state file is never overwritten.
- Invalid specs are summarized in one line and listed in `backlog.md`.
- In a project that Pi does not trust, no chain file is read.

A missing `.pi/chain.json` means defaults, a missing specs folder means an empty backlog and a missing `state.json` means no stored states.

### The chain

With `--chain`, once the files are loaded, the extension runs this cycle:

1. It selects the next batch: the highest-priority ready item, plus ready items with the same area and mode within `pointBudget`.
2. It marks the batch `in_progress` in `state.json` and regenerates `backlog.md`.
3. It opens a fresh session and sends a kickoff prompt with the item specs, the instructions for the item mode and the closing rules.
4. The session implements the items and reports each one with the `chain_report` tool: `item`, `status` (`done`, `built_awaiting_check`, `blocked_decision` or `failed`), `summary`, `decisions`, `manual_checks`, `open_questions` and `files`, all mandatory. A report is rejected for an item outside the batch or already reported. A `done` report becomes `built_awaiting_check` when the spec has `manual_check: true` or the report lists manual checks.
5. When the run ends, every item without a valid report counts as a failed attempt and becomes `failed`, and the next batch starts.

The chain stops with a message when no item is ready. Items found `in_progress` when `pi --chain` starts, left by an interrupted run, are closed as failed attempts.

- **Pausing:** pressing Escape aborts the run and pauses the chain without failing the items. `/chain-next` resumes it; items of the paused batch still without a report are then closed as failed attempts.
- **Executor:** only `direct` is available: the chain session implements the items itself. `executor: "auto"` uses it; `"pi-subagents"` stops the chain with an error until that executor is supported.
- **Not yet:** the extension does not run `testCommand`, start the final reviewer or commit. Until then a `done` report is recorded without independent verification, and the changes stay uncommitted in the working tree. Retries are not implemented either: a failed attempt is final, and the operator resets it by removing the item from `state.json`.

### Item specs

One file per item, named after its id (for example `docs/specs/AUTH-012.md`). Every frontmatter field is optional:

```yaml
---
size: M            # S | M | L (default M)
area: auth-api     # code area; only items from the same area share a session (default general)
mode: pipeline     # direct | pipeline | heavy (default pipeline)
priority: 2        # 1 is the most urgent (default 3)
deps: [AUTH-010]   # ids of the items this one depends on
manual_check: false
---

What to build, constraints and acceptance criteria.
```

### Configuration

Per-project settings live in `.pi/chain.json`. Every field is optional, and unknown keys are rejected to catch typos. Committing the file is recommended.

The paths (`backlog`, `specsDir`, `analystStagingDir`, `logsDir`) are relative to the project and must stay inside it: absolute paths and paths escaping with `..` are rejected. `backlog` must name a file and cannot point at `.pi/chain.json` or inside `.pi/chain/`. Backslashes are read as `/`.

```json
{
  "specsDir": "docs/specs",
  "testCommand": "npm test",
  "pointBudget": 6,
  "maxHoursPerChain": 10,
  "executor": "auto",
  "review": { "enabled": true, "model": "anthropic/claude-sonnet-4-5", "thinking": "high" }
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `backlog` | `backlog.md` | Generated, read-only backlog view |
| `specsDir` | `docs/specs` | Item specs with frontmatter |
| `analystStagingDir` | `.pi/chain/staging` | Where the analyst writes drafts not yet promoted to specs |
| `testCommand` | `npm test` | Command the extension runs to verify an item |
| `logsDir` | `.pi/chain/logs` | JSONL logs, one file per chain launch |
| `pointBudget` | `6` | Maximum points per session, with S = 1, M = 3, L = 8 |
| `maxHoursPerChain` | `10` | The chain pauses after this many hours |
| `maxCostPerChain` | none | The chain pauses after this cost in USD |
| `executor` | `auto` | `auto`, `pi-subagents` or `direct` |
| `agents.analyst`, `agents.worker`, `agents.reviewer` | `scout`, `worker`, `reviewer` | Agent used for each role by the `pi-subagents` executor |
| `review.enabled` | `true` | Final review by a separate Pi process; can be turned off only with the `pi-subagents` executor |
| `review.model` | session model | Model of the final reviewer, as accepted by `pi --model` |
| `review.thinking` | session level | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `watcher.debounceSeconds` | `5` | Wait after the last spec change before reacting |
| `watcher.fallbackPollMinutes` | `5` | Safety poll in case the watcher misses events |
| `watchdogMinutes` | `30` | No progress for this long means the session is hung |
| `retry.maxAttempts` | `3` | Attempts before an item becomes `failed` |
| `retry.backoffMinutes` | `[1, 5, 15]` | Wait before each retry; the last value repeats |
| `retry.quotaPollMinutes` | `30` | Retry interval when a quota block gives no reset time |

## Security

The chain runs unattended. Before using it on a project, keep in mind:

- Chain files are read only in projects that Pi trusts.
- `testCommand` from `.pi/chain.json` is run as a shell command. Treat that file like any other script in the repository, and review it in projects you did not write.
- The chain edits files and creates git commits in the working directory. Run it on a branch or in a dedicated worktree.
- Use `maxHoursPerChain` and `maxCostPerChain` to limit how long and how much a chain can run.

## Development

```bash
npm install
npm run check   # typecheck, then tests
```

All logic lives in `src/` as pure functions tested in `test/`. `extensions/chain/index.ts` contains only the Pi integration. Pi's documentation for the installed version is in `node_modules/@earendil-works/pi-coding-agent/docs`.

## License

[MIT](LICENSE)

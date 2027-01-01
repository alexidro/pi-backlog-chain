# pi-backlog-chain

A [Pi](https://pi.dev) extension that works through a backlog of specs with dependencies, autonomously and for hours. It picks the next ready items, runs them in a fresh session, has the result checked by an independent reviewer and commits it. When an item needs the operator, its dependents are parked and the chain keeps going with everything else.

> [!WARNING]
> **Early development.** The chain runs batches of items in fresh sessions, verifies and commits each one, retries failures and waits out quota blocks, but it is not yet proven on long unattended runs, and reports and logs are still missing. See [Status](#status).

## How it works

- **Specs are the backlog.** Each item is a Markdown file in `docs/specs/` with optional YAML frontmatter: size, code area, mode, priority, dependencies.
- **The extension owns the state.** Item states live in `.pi/chain/state.json`, written only by the extension. `backlog.md` is a generated, read-only view.
- **Adaptive batches.** Each session takes the highest-priority ready item and adds others from the same area and mode, within a point budget.
- **Fresh context.** Every batch runs in a new Pi session.
- **Whoever implements does not self-certify.** The extension runs the tests itself and starts a separate, read-only Pi process as the final reviewer. Accepted items get one commit each.
- **Parking instead of stopping.** Items that are failed, invalid or waiting for the operator park their dependents. The rest of the queue keeps going.
- **Analyst in parallel.** `/backlog-chain-analysis` opens a session that can read the code and write specs but nothing else, so you can add items while the chain runs.
- **Pluggable execution.** Work is done through [pi-subagents](https://github.com/nicobailon/pi-subagents) when it is installed, or directly by the chain session otherwise.

## Status

| Area | State |
| --- | --- |
| `/backlog-chain-start` command, session markers, terminal title and footer status in chain sessions | Done |
| Resume prompt after a crash | Done |
| `.pi/chain.json` loading and validation at session start | Done |
| File layer: specs and `state.json` loading, atomic writes, `backlog.md` regeneration at session start | Done |
| Batch selection and session cycle (one fresh session per batch, `chain_report`) | Done |
| `direct` executor | Done |
| Interactive setup, `/backlog-chain-setup` and `/backlog-chain-config`, global settings file | Done |
| Verification by the extension (tests, final reviewer) and one commit per item | Done |
| `pi-subagents` executor (detected over its event-bus RPC) | Done |
| `/backlog-chain-analysis`: analysis sessions, analyst tools and restrictions | Done |
| Listening mode and lock | Done |
| Control commands (stop, freeze, thaw, note) | Done |
| Retries, quota handling, watchdog, chain caps, optional launcher | Done |
| JSONL logs, `/backlog-chain-log`, `/backlog-chain-digest` | Planned |

## Requirements

- [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`)
- Node.js 22.19 or later
- Optional: [pi-subagents](https://github.com/nicobailon/pi-subagents), used as the execution backend when available
- Optional, for the [launcher](#unattended-runs-the-launcher): a POSIX shell (Linux, macOS, WSL); tmux if you want to detach from it

## Installation

The package is not on npm yet. Install it from GitHub:

```bash
pi install git:github.com/alexidro/pi-backlog-chain
```

Add `-l` to install it only for the current project. To try it once without installing it, use `pi -e git:github.com/alexidro/pi-backlog-chain`.

## Usage

Open `pi` in the project as usual and type:

```text
/backlog-chain-start
```

It can also be passed as Pi's initial message: `pi "/backlog-chain-start"`. The extension registers no CLI flags. A command runs only after Pi's startup has finished, so the first chain session opens once every extension is ready.

| Command | Effect |
| --- | --- |
| `/backlog-chain-setup` | Initializes the project: guided questions, then writes `.pi/chain.json`, the specs guide and template, and `backlog.md` |
| `/backlog-chain-config` | Changes the settings of an initialized project, starting from the current values |
| `/backlog-chain-start` | Starts the chain, or resumes it after a pause, a stop or a crash |
| `/backlog-chain-next` | Internal: the chain dispatches it by itself after every batch. Typed by hand it works like `/backlog-chain-start`, except that it does not undo a stop |
| `/backlog-chain-stop` | Lets the current session finish, then starts no more (see [Stop, freeze and notes](#stop-freeze-and-notes)) |
| `/backlog-chain-freeze` | Interrupts work immediately and records the frozen session |
| `/backlog-chain-thaw` | Reopens the frozen session and resumes its work |
| `/backlog-chain-note <text>` | Passes details to the running session and saves them with its items |
| `/backlog-chain-analysis` | Opens an analysis session that can read code and write specs only (see [Analysis sessions](#analysis-sessions)) |

Each chain session is marked with a `backlog-chain` custom entry in its session file, which lists the items it owns. Only marked sessions get the chain's behavior: the terminal title "π Chain", the footer status, the `chain_report` tool and the `backlog.md` regeneration. An ordinary `pi` session in the same project is left alone.

When the chain starts, and at the start of every chain session, the extension loads `.pi/chain.json`, the specs in `specsDir` and `.pi/chain/state.json`, then regenerates `backlog.md`. Problems are reported to the operator (a notification, or stderr without UI):

- An invalid `.pi/chain.json` or `state.json` stops the chain and nothing is written; the state file is never overwritten.
- Invalid specs are summarized in one line and listed in `backlog.md`.
- In a project that Pi does not trust, no chain file is read.

A missing specs folder means an empty backlog and a missing `state.json` means no stored states. A missing `.pi/chain.json` means the project is not initialized (see below).

### Setup and configuration

A project without `.pi/chain.json` is not initialized, and every command except `/backlog-chain-setup` refuses to run in it. With the interactive TUI the command offers a dialog, "Run setup now" (selected, so Enter runs it) or "Cancel", and continues after a completed setup (for example `/backlog-chain-start` then starts the chain). Without a UI it only reports "Project not initialized: run /backlog-chain-setup first". Ordinary sessions in an uninitialized project show nothing. If `.pi/chain.json` disappears while the chain runs on its own (waiting for new specs, or between batches), no dialog opens: the chain stops, the footer shows paused, and a notification says to run `/backlog-chain-setup`.

The dialogs of the setup, of `/backlog-chain-config` and the "not initialized" one look like Pi's own: a border above and below, key hints at the bottom, and the colors of your theme (the heading in the accent color, warnings in the warning color, examples and tool origins muted, the selected row highlighted, `[x]` and `[ ]` told apart). A list shows from 3 to 6 choices, following the height of the terminal, with a position line such as `(4/12)` when there are more; it scrolls with the cursor and adapts when you resize. The keys are those of Pi's selectors (up, down, page up, page down, confirm, cancel). Turning a tool on or off changes its mark in place. On a short terminal the explanation is shortened or dropped before the choices; below about 12 rows the key hints and the bottom border may not fit, and on very narrow screens long lines are cut. In RPC mode the same questions use Pi's plain select and input dialogs.

`/backlog-chain-setup` needs the interactive TUI (without it, nothing is written). In order:

1. A project that already has `.pi/chain.json` is pointed to `/backlog-chain-config`. An unreadable or invalid `.pi/chain/state.json` stops the setup here, with the error, before any question; nothing is written, and the file is never overwritten (fix or remove it by hand).
2. "Use defaults", "Configure step by step" or "Cancel"; the dialog says what the setup creates and what each choice does (defaults: nothing more is asked and `/backlog-chain-config` changes settings later; step by step: one explained question per option; cancel: nothing is written). Step by step asks one question per option, grouped by topic, with a short explanation under each (what the setting is, an example, and whether it is already used), and the default shown; an empty answer keeps it and an invalid answer repeats the question with the error. `review.model` offers the models available in Pi plus "same as the session"; `agents` lists the agents found (pi-subagents builtins and user or project agents) and accepts any other name; `agents` and `review.enabled` are skipped with the `direct` executor.
3. If `~/.pi/agent/chain.json` is missing, the weekly quota reset is asked once (it can be skipped).
4. If `specsDir` already holds spec files, a summary shows how many have backlog-chain metadata, how many have none (they would all be treated as ready work, even if already done) and how many are invalid. Choices: use another folder, use this folder and mark the existing files as done (recorded in `.pi/chain/state.json` as "existing at setup"; invalid files, and files whose name is not a valid id, are not recorded: they stay invalid until fixed and the summary says how many), use it as is, or cancel. Your files are never modified. Specs kept in other folders are neither used nor converted.
5. If the `backlog` path names an existing file that the chain did not generate, you choose another path or cancel: such a file is never overwritten.
6. A confirmation, then the setup writes `README.md` (a short guide to the spec format) and `_template.md` in `specsDir` (never overwriting existing files), `backlog.md`, and `.pi/chain.json` last with every field explicit. Cancel at any point writes nothing.
7. If `.gitignore` does not yet ignore `.pi/chain/`, one question that explains what `.pi/chain/` holds and why a changed `.gitignore` must be committed, with three choices: "Leave .gitignore as it is (you can add the line later by hand)" (the first, so Enter changes nothing), "Add the line (you commit .gitignore yourself)", or "Add the line and commit it (a commit with .gitignore alone)". The commit is offered only when the project is a git repository and `.gitignore` had no uncommitted changes before; it contains only `.gitignore` (files you already staged stay staged and out of it) and its message names the branch. If git refuses it (a hook, no identity), the line stays in the file and you are told what to do. The chain does not start while `.gitignore` is changed and uncommitted, so a start command that ran the setup stops with a message.

The confirmation of the setup ("Write the setup") and of `/backlog-chain-config` ("Save the settings") is a short list of three choices, the confirming one first, so it stays on screen on a terminal of 24 rows: "Write the setup" (or "Save the settings"), "Show the full settings" and "Cancel". A line under the question says what the confirming choice does ("Write the setup" creates the files now; "Save the settings" rewrites `.pi/chain.json` only). The title holds a compact summary: only the settings that differ from the defaults (the first four, then how many more), and, for the setup only, the files that will be written and the optional extras (existing specs marked as done, the `.gitignore` line, the weekly reset). "Show the full settings" opens the complete list (for the setup also the files and the global file) and returns to the choice. Escape on the choice cancels; in the full list it goes back to the choice.

`/backlog-chain-config` asks the same questions starting from the current values, asks for a confirmation and rewrites `.pi/chain.json`. It never touches specs or state.

`README.md` and files whose name starts with `_` in `specsDir` are not items: the folder can hold a guide and a template next to the specs, and the watcher ignores them.

### The chain

`/backlog-chain-start` runs this cycle:

1. It selects the next batch: the highest-priority ready item, plus ready items with the same area and mode within `pointBudget`.
2. It marks the batch `in_progress` in `state.json` and regenerates `backlog.md`.
3. It opens a fresh, marked session and sends a kickoff prompt with the item specs, the instructions for the item mode and the closing rules.
4. The session implements the items and reports each one with the `chain_report` tool: `item`, `status` (`done`, `built_awaiting_check`, `blocked_decision` or `failed`), `summary`, `decisions`, `manual_checks`, `open_questions` and `files`, all mandatory. A report is rejected for an item outside the batch or already reported. A `done` report becomes `built_awaiting_check` when the spec has `manual_check: true` or the report lists manual checks.
5. A report of `done` (or `built_awaiting_check`) is verified before it is recorded, see [Verification and commits](#verification-and-commits).
6. When the run ends, every item without a valid report counts as a failed attempt, and the session dispatches `/backlog-chain-next` for the next batch.

With no ready item the chain does not stop: it goes to [listening mode](#listening-mode). Before selecting a batch, `/backlog-chain-start` closes the items still `in_progress` as failed attempts.

- **Footer status:** chain sessions show `backlog chain running...` in green while the chain works, `backlog chain paused` in grey after an abort, a stop, a stop on error, or when a chain session is reopened, and `backlog chain frozen` in grey after a freeze; while it waits for new specs it shows `backlog chain listening...` in green.
- **Pausing:** pressing Escape aborts the run and pauses the chain without failing the items. To resume, either write to the agent in the same session, without leaving it (a `/reload` is fine; for example "continue"): when that run ends, the batch is closed as usual and the chain goes on. Or run `/backlog-chain-start`: the unreported items of the paused batch are closed as failed attempts ("batch closed by /backlog-chain-start before the item was reported") and the next batch starts. While a run is going, `/backlog-chain-start` and `/backlog-chain-next` are refused with a warning.
- **After a crash:** if Pi stops while items are `in_progress`, the next time `pi` starts in the project it warns that the chain was interrupted and pre-fills the editor with `/backlog-chain-start`; press Enter to resume. The chain never restarts by itself. Those items are closed as failed attempts ("interrupted: the chain stopped before the item was reported").
- **Reopened chain sessions:** a chain session reopened with `pi -c`, `/resume` or `/fork` keeps the title, the grey status and `chain_report`, but writing to the agent there does not continue the chain; run `/backlog-chain-start` to resume. Its leftover items are closed as interrupted.
- **Executor:** `direct` makes the chain session implement the items itself. `pi-subagents` (optional, never bundled) makes it an orchestrator that runs an analyst, a worker and a reviewer as children, using the agents named in `agents`; for `direct` mode items only a worker runs. Before each batch the chain sends a `ping` over pi-subagents' event bus (`subagents:rpc:v1:request`, one-second timeout), with the registered tools as a fallback signal. `executor: "auto"` uses `pi-subagents` when detected and `direct` otherwise; a forced `"pi-subagents"` that is not detected stops the chain with an error. The kickoff tells the orchestrator to call `subagents_enable` first when `subagent` is not active, to run children in the foreground with a fresh context and to put the chain rules in each child's task text.
- **Failed attempts are retried**, and quota blocks, hangs and long runs are handled: see [Resilience](#resilience).

### Resilience

**Retries.** An attempt that fails (tests or review rejected, an item reported `failed`, a run that ends without a report, a crash, a hang, a model error) is tried again. The chain waits `retry.backoffMinutes` before each retry (the last value repeats) and wakes up by itself when nothing else is ready. `backlog.md` shows the item as "retry pending" with the time and the cause, and its dependents wait. After `retry.maxAttempts` attempts the item is `failed` for good and its dependents are parked; to try it again, remove it from `.pi/chain/state.json`. A retry gets the reason, the reviewer's findings and the failed branch of the earlier attempt.

**Quota and rate limits.** When a run stops on a quota or rate limit error (after Pi's own retries), the chain freezes itself: the items stay `in_progress` and no attempt is counted. It then makes a very small test call, and only when that succeeds it thaws the session. The time of the call is:

1. the reset time stated in the error, when there is one;
2. otherwise, for an error that speaks of a weekly limit, `quotaWeeklyReset` from the global settings;
3. otherwise every `retry.quotaPollMinutes`.

If the block comes back after three thaws without any report, the items are closed as failed attempts. `/backlog-chain-thaw` also works by hand at any time. The wait needs Pi to stay open (or the launcher); errors are recognized from their text and HTTP status, so an unusual one may be treated as an ordinary failure.

**Errors that need you** (credentials, billing): the chain stops at once and says why. The items stay `in_progress`, with the cause in `backlog.md`, and no attempt is counted. Fix the account, then run `/backlog-chain-start`, or write to the agent in the same session.

**Watchdog.** A run with no progress (no model output and no tool output) for `watchdogMinutes` is stopped and counts as a failed attempt. This includes a command that prints nothing and never ends, so raise the value if your agent runs long silent commands. The chain's own tests and review, and subagent calls, are not counted as silence. A computer that sleeps during a run can trigger it. While a run is going the extension writes `.pi/chain/heartbeat`.

**Caps.** `maxHoursPerChain` (hours since you started the chain, including idle and waiting time) and `maxCostPerChain` (USD) are checked before each new batch: when one is reached the chain pauses, so the batch in progress can go beyond it. `/backlog-chain-start` typed by you starts counting again; the chain's own steps and a relaunch by the launcher do not. The record is `.pi/chain/run.json`. The cost is an estimate from below: it covers chain sessions, the final reviewer, pi-subagents children when reported, and test calls, and it misses the cost of a run that crashed.

### Unattended runs: the launcher

If the Pi process itself dies, nothing inside it can restart it. The package ships an optional launcher for that; the chain works the same without it.

```bash
/path/to/pi-backlog-chain/bin/backlog-chain-launch [--no-tmux] [project-folder]
```

The script is in the installed package: for a user-wide install from GitHub, `~/.pi/agent/git/github.com/alexidro/pi-backlog-chain/bin/backlog-chain-launch` (with `-l`, the same path under the project's `.pi/git/`). The project must be set up and trusted, with the extension installed.

- It runs `pi "/backlog-chain-start"` and **relaunches Pi every time it exits**, also after `/quit`, with `/backlog-chain-start --relaunch`: the chain resumes, a stop requested with `/backlog-chain-stop` and the caps are kept, and a quota wait goes on.
- **To stop it**, quit Pi and press Ctrl+C during the announced wait before the relaunch. The wait grows when Pi keeps exiting quickly, and after five quick exits in a row the launcher gives up.
- **With tmux** installed, the loop runs in a tmux session named after the project: close the terminal or drop the SSH connection and it goes on. The session is named `backlog-chain-<folder>-<number>`: tmux shows the name when you detach, and `tmux ls` lists it. `tmux attach -t <name>` brings it back, and running the launcher again attaches instead of starting a second loop.
- **Without tmux** (or with `--no-tmux`) the loop runs in the current terminal and ends with it.
- **Commands left running.** A Pi that crashes or is killed cannot stop the commands it was running, so after every Pi exit, and when the launcher itself stops, the launcher stops them (SIGTERM, then SIGKILL after 10 seconds) and says how many and their names. It finds them by an environment variable that only that Pi run has, so other projects and your own processes are left alone. This also stops **what the agent started on purpose to keep running**, such as a dev server in the background. It is not a guarantee: see the limits below.
  - It works on Linux and WSL. On macOS the launcher cannot read another process's environment, so commands keep running as before.
  - Not stopped: containers (for example `docker compose up -d`), commands started in a tmux server that was already running, tmux servers themselves (and any process whose name starts with `tmux`), and processes that drop or hide their environment (`sudo`, `env -i`, `ssh-agent`).
  - If the launcher itself is killed with SIGKILL it cannot clean up.
- It also kills a Pi that is completely stuck: one whose heartbeat shows no progress for `watchdogMinutes` plus five minutes during a run. An idle, listening, paused or frozen chain is never killed.

### Stop, freeze and notes

These commands are typed in the Pi session that runs the chain. They work while the agent is working.

**Stop** ends the chain cleanly. `/backlog-chain-stop` lets the current session finish (the footer stays green until then), then opens no new one and shows `backlog chain paused`. A listening chain pauses at once. The request is stored in `.pi/chain/stop`; only `/backlog-chain-start` removes it, then selects again right away. There is no separate resume command. With no chain in this Pi process and no frozen chain, nothing is written.

**Freeze** stops everything immediately, for when you notice a problem. It works in the batch session the chain is running, also after Escape. `/backlog-chain-freeze` interrupts the agent and writes `.pi/chain/freeze.json` (session, items, phase and state). The working tree is left as it is, possibly with uncommitted or staged changes. A git commit that was already running cannot be interrupted, so its item may still be recorded.

- While frozen, `/backlog-chain-start`, `/backlog-chain-next` and `chain_report` are refused, also in other Pi processes, and no item is closed. Writing to the agent does not restart the chain.
- `/backlog-chain-thaw` reopens the frozen session and asks the agent to continue. It also works from another session or after restarting Pi, which pre-fills the command. Resuming the session by hand (`/resume`) is not a thaw.
- While the Pi process that froze the chain is open, it keeps the lock: thaw there, or quit it first.
- To give up a frozen batch, delete `.pi/chain/freeze.json` by hand, then run `/backlog-chain-start`: the open items are closed as failed attempts and their changes saved on a failed branch.
- With pi-subagents, children running in the foreground are interrupted; children started in the background keep running.

**Notes** add details while the agent works. `/backlog-chain-note <text>` appends the text to `.pi/chain/notes/<ID>.md` for every open item of the batch, then delivers it: during a run it reaches the agent before its next model call (steering); after Escape it goes with your next message, without restarting the work; while frozen it is sent on thaw. Saved notes are also added to the kickoff of a later attempt and given to the final reviewer. Subagents already running do not see them unless the orchestrator passes them on. Notes are local files and are never committed.

### Listening mode

With an empty queue the chain stays alive and starts again by itself when the specs change. Started from an ordinary session, `/backlog-chain-start` with nothing ready opens a marked session that listens; from a chain session it listens in place.

- **Watcher:** the specs folder is watched while listening. Changes to `README.md` and files starting with `_` are ignored. The chain reacts `watcher.debounceSeconds` after the last change, so a file still being written does not start it.
- **Fallback poll:** every `watcher.fallbackPollMinutes` the chain checks again, in case the watcher missed an event. If the watcher cannot be opened, the poll alone keeps the chain going.
- **Selection at every wake-up:** the ready items are recomputed; if there are none, the chain goes back to listening. A change that arrives during a selection or a run is picked up by the next poll.
- **Lock:** before selecting and starting a session the chain takes `.pi/chain/lock` (PID and timestamp) and releases it when the session closes. If another live process holds it, the chain keeps listening and warns. A lock whose process is gone is taken over.
- **Specs are inputs:** the specs folder is never committed, saved on a failed branch or cleaned by the chain, and uncommitted specs do not count as a dirty tree, so a spec you just wrote can start a batch.
- **After a reload or reopen:** a reloaded listening session keeps listening; a reopened one comes back paused; run `/backlog-chain-start` to resume.

### Analysis sessions

`/backlog-chain-analysis` (needs an initialized, trusted project) opens a new session marked as an analysis session: title "π Analysis" and a yellow `backlog analysis` footer status. Run it in another terminal while the chain works; it is refused in a session that is running, listening or opening the chain, and the chain commands (`/backlog-chain-start`, `/backlog-chain-next`) are refused inside an analysis session.

- **Restrictions**, from the first turn and after `/reload`: only the tools on an allow list are active, and a call to any other tool is refused, also a tool turned on later. The list is `read`, `grep`, `find`, `ls`, `write`, `edit`, the three `chain_*` tools below, the web tools `web_search`, `source_check`, `fetch_content`, `get_search_content` and `web_enable`, `tool_search`, and the names in `analysisExtraTools`. Shells and pi-subagents tools are never allowed. `write` and `edit` are blocked outside `specsDir` and `analystStagingDir`: paths are resolved exactly as Pi's tools resolve them (Pi 1.11 and later keep a leading `@` as part of the name), `..` and symlinks included, and anything that cannot be resolved is refused. They are also blocked in any `.pi/` or `.git` folder and in Pi's agent folder, even when a link leads there from an allowed folder (see the folder rule in [Configuration](#configuration)). `/new` or `/resume` opens an ordinary session and leaves analysis mode.
- **More tools:** to allow other tools, such as those of another extension, list them in `analysisExtraTools` or pick them in `/backlog-chain-setup` (step by step) and `/backlog-chain-config`. A tool turned on there can do whatever it does, also change files: the chain does not check it. A name that is not installed is ignored with a warning and kept in the file.
- **Tools**, registered only in analysis sessions: `chain_add_item` and `chain_update_item` validate the spec like the chain does and write it atomically into `specsDir` or `analystStagingDir` (ids starting with `_` are refused). Updating the spec of an item that is `in_progress` is refused, and so is a `write` or `edit` on its spec file (pass the change on with `/backlog-chain-note`). A short-lived `.pi/chain/analyst.lock` keeps two analysis sessions from writing at once.
- **Promotion:** `chain_promote_item` moves a valid draft from `analystStagingDir` to `specsDir` after you approve it in the session, and refuses an id that already exists. The promotion is committed on its own (`<ID>: add spec`, only that file). While a chain is running it is queued in `.pi/chain/promote-queue/` and applied between two batches, before the next clean-tree check, so it never lands between an item's stage and commit.
- **Limits:** the paths of `write` and `edit` are the only arguments checked. Renamed web tools are not on the allow list (add them with `analysisExtraTools`). If `specsDir` is ignored by git, the draft is moved without a commit and the tool says so.

### Verification and commits

The extension never trusts the session's word. Inside `chain_report`, for every item reported `done` or `built_awaiting_check`:

1. It stages the item's changes (everything except the chain's own files, see below). With nothing to commit the attempt fails ("no changes to commit").
2. It runs `testCommand` with `sh -c` and records the output under `.pi/chain/verification/`. If the tests fail, the attempt fails and the review is skipped.
3. Unless the review is off, it starts a separate, read-only Pi process: `pi --mode json --no-session --tools read,grep,find,ls`, plus `--model` and `--thinking` from `review` when set. It receives only the item spec, your notes on the item (`/backlog-chain-note`), the diff and the test output, never the session's conversation. Its answer and its cost are read from the JSON events. The reviewer must end its answer with `VERDICT: approved` or `VERDICT: changes` and a `FINDINGS:` list; anything it cannot parse, a non-zero exit or a timeout counts as a rejection. The `pi` binary is the one on `PATH`.
4. If tests and verdict pass, it commits the item as `<ID>: <first line of the summary>` and records the commit in `state.json`. Git hooks are not bypassed: a failing commit counts as a failed attempt.
5. Otherwise the attempt is recorded as `failed` with the reason and the reviewer's findings, the uncommitted changes are saved on the branch `chain/failed/<ID>-<attempt>` (without moving `HEAD`) and the working tree is restored to the last commit. The agent is told to move on to the next item. The findings and the branch are attached to the kickoff of a later attempt of the item.

The same save-and-restore runs for items reported `failed` or `blocked_decision` and for items closed without a report. If the changes cannot be saved, the tree is left untouched, the item stays `in_progress` and the chain stops.

- **After the commit:** the tree must be clean. If files are left that Git does not ignore (coverage, snapshots, caches written by the tests, or files changed by a commit hook), the item stays accepted but the chain stops and lists them; add generated files to `.gitignore`. If the state cannot be written after a commit, the chain stops and names the commit so you can reconcile `state.json` before `/backlog-chain-start` (which would otherwise close the item as interrupted). A failed `backlog.md` write after the state is saved is only a warning.
- **Reports after a stop:** once the chain has stopped because of an error (including the two cases above), any later `chain_report` from the same session is refused and nothing is staged, verified or committed; the agent is told to end its turn. The item stays `in_progress` and the next `/backlog-chain-start` closes it. Pausing with Escape is not a stop: reports are accepted again when the batch continues.
- **Review setting:** `review.enabled: false` is honored only with the `pi-subagents` executor. With `direct` (including `auto` falling back to it) the review stays on and a warning is shown.
- **Git is required:** the project must be a git repository with at least one commit. Before each batch the working tree must have no uncommitted changes outside the chain's files; otherwise the chain stops and asks you to commit or stash them.
- **Chain files:** `.pi/chain.json`, `.pi/chain/`, the `backlog`, `logsDir` and `analystStagingDir` paths are never committed, saved or deleted by the chain. Commit `.pi/chain.json` yourself. Ignored files are neither saved nor deleted.
- **Timeouts:** tests and reviewer 30 minutes each (also the `git commit`, for hooks), other git commands 2 minutes.
- **Limits:** an agent that commits by itself despite the instructions hides its commit from the diff.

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

Per-project settings live in `.pi/chain.json`, written by `/backlog-chain-setup`. The file marks the project as initialized. Inside it every field is optional (a missing field takes its default), and unknown keys are rejected to catch typos. Committing the file is recommended.

The paths (`backlog`, `specsDir`, `analystStagingDir`, `logsDir`) are relative to the project and must stay inside it: absolute paths and paths escaping with `..` are rejected. `backlog` must name a file and cannot point at `.pi/chain.json` or inside `.pi/chain/`. Backslashes are read as `/`.

`specsDir` and `analystStagingDir` are the folders analysis sessions write in, so they have one more rule, checked in the file and in the setup and config dialogs. They cannot be:

- the project root;
- a `.pi` folder or anything inside one, at any depth (also `packages/app/.pi`), because Pi loads its settings and code from there. The only exception is a subfolder of the project's own `.pi/chain/` that the chain does not use for its own files, such as the default `.pi/chain/staging` (`.pi/chain/` itself, `notes`, `verification`, `promote-queue`, `logs` and the folder of your `logsDir` are refused);
- a `.git` folder or anything inside one, at any depth.

The error names the folder and says why.

Analysis sessions also follow links to where they really lead, both with `write` and `edit` and with the `chain_*` tools (promotions queued for a running chain included). A file is refused when it really is in a `.pi` or `.git` folder, or in Pi's agent folder (`~/.pi/agent`, or wherever `PI_CODING_AGENT_DIR` moves it), inside or outside the project. Links to other folders outside the project, such as `docs/specs` pointing to `/data/specs`, keep working. If the project itself lives in one of those folders, the paths inside the project are not affected.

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
| `analysisExtraTools` | `[]` | More tools allowed in analysis sessions; `bash`, `powershell` and pi-subagents tools are rejected (see [Analysis sessions](#analysis-sessions)) |
| `logsDir` | `.pi/chain/logs` | JSONL logs, one file per chain launch |
| `pointBudget` | `6` | Maximum points per session, with S = 1, M = 3, L = 8 |
| `maxHoursPerChain` | `10` | The chain pauses this many hours after you start it |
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

Account-wide settings live in `~/.pi/agent/chain.json`, asked by the setup when the file is missing. Unknown keys are rejected here too.

```json
{
  "quotaWeeklyReset": { "day": "monday", "time": "09:00", "timezone": "Europe/Rome" }
}
```

`day` is a weekday name in English, `time` is `HH:MM` and `timezone` an IANA name; all three are required together. An empty `{}` means no weekly reset. The value is used to wait out a weekly quota block (see [Resilience](#resilience)).

## Security

The chain runs unattended. Before using it on a project, keep in mind:

- Chain files are read only in projects that Pi trusts.
- `testCommand` from `.pi/chain.json` is run as a shell command. Treat that file like any other script in the repository, and review it in projects you did not write.
- The chain edits files and creates git commits in the working directory. When an attempt fails it restores the working tree to the last commit (`git restore` and `git clean -fd`, after saving the changes on a `chain/failed/*` branch). Run it on a branch or in a dedicated worktree, and keep your own uncommitted work out of the tree: the chain refuses to start with changes outside its own files.
- The final reviewer is a separate `pi` process with read-only tools, but it still reads the project, including its context files.
- Use `maxHoursPerChain` and `maxCostPerChain` to limit how long and how much a chain can run. They are checked between batches, and the cost is an estimate from below: set a spending limit on your account too.
- The launcher keeps restarting an agent that can edit files and run commands, with your permissions, until you stop it. Anyone who can attach to its tmux session (your user, also over SSH) controls that agent.
- After a Pi exits, the launcher kills the processes that Pi run left behind. Do not count on it to contain the agent: a process can escape it (see [the launcher](#unattended-runs-the-launcher)).
- A quota wait makes small paid test calls by itself.
- Analysis sessions limit which tools the model can call; they are not a sandbox. The guard does not check what a tool in `analysisExtraTools` does. Allowed tools are recognized by name, so an extension that replaces one of them (such as `tool_search`) is trusted, and an extension that rewrites the arguments of a call after the guard has checked it is not detected. `fetch_content` may save files, such as a cloned repository, outside the project.
- An analysis session can write inside `specsDir` and `analystStagingDir`. Neither may be the project root, a `.pi/` folder (except an unused subfolder of the project's `.pi/chain/`), a `.git` folder or Pi's agent folder, and `write`, `edit` and the `chain_*` tools check the real location, links included, so it cannot change its own settings or add code Pi or git runs from there. Not covered: a folder other tools run code from, such as a `core.hooksPath` folder (`.husky/`) or `.agents/skills`. Do not use one as specs or staging folder.

## Development

```bash
npm install
npm run check   # typecheck, then tests
```

All logic lives in `src/` as pure functions tested in `test/`. `extensions/chain/index.ts` contains only the Pi integration. Pi's documentation for the installed version is in `node_modules/@earendil-works/pi-coding-agent/docs`.

## License

[MIT](LICENSE)

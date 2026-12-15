# Changelog

All notable changes to this package are documented here. Pi shows the entries newer than the installed version after an update, so headings must follow the `## [x.y.z] - YYYY-MM-DD` format and match the `version` in `package.json`.

## [Unreleased]

### Added

- Interactive setup: `/backlog-chain-setup` initializes a project with guided questions (defaults shown, invalid answers repeated, questions that do not apply skipped), checks an existing specs folder (summary, optional "mark existing as done"), never overwrites a backlog file the chain did not generate, and writes `.pi/chain.json`, a spec guide and template in `specsDir`, `backlog.md` and an optional `.gitignore` entry. `/backlog-chain-config` changes the settings afterwards. Both need the interactive TUI.
- Global settings file `~/.pi/agent/chain.json` (weekly quota reset), validated like the project file.
- `README.md` and files starting with `_` in `specsDir` are no longer read as items.
- Setup `.gitignore` question: leave it, add the line, or add it and commit it (only `.gitignore`, only when it had no uncommitted changes). When the project stops being initialized while the chain runs by itself, the chain stops with a notification instead of opening a dialog.

- Validation and defaults for `.pi/chain.json`.
- Spec frontmatter parsing, `state.json`, status cascade with parking, batch selection and `backlog.md` rendering, as tested pure functions.
- File layer: at the start of a chain session, the extension loads and validates `.pi/chain.json`, the specs folder and `state.json`, and regenerates `backlog.md` with atomic writes. Config errors, an invalid state file and invalid specs are reported to the operator; chain files are read only in trusted projects. Configured paths must stay inside the project.
- `/backlog-chain-start` command (and the internal `/backlog-chain-next`): the chain starts from a command typed in Pi, with no CLI flags. Chain sessions are marked with a `backlog-chain` session entry; only marked sessions get the "π Chain" terminal title, a footer status (green while running, grey when paused), the `chain_report` tool and `backlog.md` regeneration. Ordinary sessions are left alone.
- Session cycle: the chain selects a batch, marks it `in_progress`, opens a fresh session with a kickoff prompt built from templates shipped in the package, and moves on to the next batch when the run ends. Escape pauses the chain; writing to the agent continues the batch, while `/backlog-chain-start` closes its unreported items and moves on. Commands are refused while a run is going. The `direct` executor (used for `executor: auto` until pi-subagents support lands) makes the chain session implement the items itself.
- `chain_report` tool with mandatory fields; each report updates `state.json` and `backlog.md`. Items left without a valid report count as failed attempts.
- After a crash, the next `pi` start in a project with items left `in_progress` warns that the chain was interrupted and pre-fills `/backlog-chain-start`. Leftover items are closed with a reason that tells a paused batch from an interrupted one.
- Verification owned by the extension: reported items are checked by running `testCommand` and by a separate read-only `pi -p` final reviewer with a strict verdict (anything unparseable is a rejection); passing items are committed as `<ID>: <summary>` and the commit is recorded in the state. Failed attempts save their changes on `chain/failed/<ID>-<attempt>` and leave a clean tree; the reviewer's findings are attached to the next attempt's kickoff. `review.enabled: false` is honored only with the `pi-subagents` executor. The chain requires a git repository and a clean tree before each batch, and never commits or cleans its own files (`.pi/chain.json`, `.pi/chain/`, backlog, logs and staging paths). After a commit the chain stops if files Git does not ignore are left in the tree, and when the state cannot be written it retries and then stops naming the commit.
- Listening mode: with an empty queue the chain stays alive (footer `backlog chain listening...`, green) and starts again when the specs change. The specs folder is watched from `session_start` of a chain session (changes to `README.md` and `_*` files are ignored), with a debounce of `watcher.debounceSeconds` and a fallback poll every `watcher.fallbackPollMinutes`; everything is closed on `session_shutdown`. The lock is taken before selecting and released when the session closes. The state machine is a pure function. The specs folder is now owned by the chain's git rules (never committed, saved or cleaned, and not part of the clean-tree check). Escape no longer gives the lock back.
- Reports after a stop: once the chain has stopped because of an error (failed verification step, files left after a commit, state not written after a commit), later `chain_report` calls from the same session are refused before any git or state work, with a message telling the agent to end its turn. The stop is cleared by `/backlog-chain-start`; an Escape pause does not count as a stop.

### Changed

- A project without `.pi/chain.json` is no longer read as "defaults": every command except `/backlog-chain-setup` requires the setup first.

# Changelog

All notable changes to this package are documented here. Pi shows the entries newer than the installed version after an update, so headings must follow the `## [x.y.z] - YYYY-MM-DD` format and match the `version` in `package.json`.

## [Unreleased]

### Added

- `--chain` and `--analyst` flags with a dedicated terminal title.
- Validation and defaults for `.pi/chain.json`.
- Spec frontmatter parsing, `state.json`, status cascade with parking, batch selection and `backlog.md` rendering, as tested pure functions.
- File layer: at session start, `--chain` and `--analyst` load and validate `.pi/chain.json`, the specs folder and `state.json`, and regenerate `backlog.md` with atomic writes. Config errors, an invalid state file and invalid specs are reported to the operator; chain files are read only in trusted projects. Configured paths must stay inside the project.
- Session cycle: `pi --chain` selects a batch, marks it `in_progress`, opens a fresh session with a kickoff prompt built from templates shipped in the package, and moves on to the next batch when the run ends. The `direct` executor (used for `executor: auto` until pi-subagents support lands) makes the chain session implement the items itself.
- `chain_report` tool with mandatory fields; each report updates `state.json` and `backlog.md`. Items left without a valid report count as failed attempts. Reports marked `done` are not yet verified independently.

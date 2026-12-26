# Chain batch: {{ITEM_IDS}}

This is an autonomous session of the pi-backlog-chain extension. Nobody is watching: work through the batch below on your own, delegating the work to subagents, then report each item with the `chain_report` tool.

## Items

{{ITEMS}}

## How to work (mode: pipeline)

These are small or medium items with real code. Handle them one at a time, in order:

1. Analyse: delegate to the analyst (`{{ANALYST_AGENT}}`) the reading of the spec and of the code it touches. Ask for the files to change, the existing patterns to follow and the risks. The analyst does not edit files.
2. Implement: delegate to the worker (`{{WORKER_AGENT}}`) the change, with tests for the new behavior. Give it the spec and what the analyst found.
3. Test: run `{{TEST_COMMAND}}` yourself. When it fails, send the failure back to the worker.
4. Review: delegate to the reviewer (`{{REVIEWER_AGENT}}`) a read-only review of the working tree against the acceptance criteria of the spec. When it finds problems, run one fix round: the worker fixes them, you run the tests again, and the reviewer checks the fixes.
5. Call `chain_report` for the item, then move to the next one.

{{DELEGATION_RULES}}

## Specs

{{SPECS}}

{{PREVIOUS_ATTEMPTS}}{{NOTES}}{{CLOSING_RULES}}

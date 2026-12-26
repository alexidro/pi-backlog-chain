# Chain batch: {{ITEM_IDS}}

This is an autonomous session of the pi-backlog-chain extension. Nobody is watching: work through the item below on your own, delegating the work to subagents, then report it with the `chain_report` tool.

## Items

{{ITEMS}}

## How to work (mode: heavy)

This is a large or cross-cutting item. Plan before anything changes:

1. Plan: delegate to the analyst (`{{ANALYST_AGENT}}`) the exploration of the code the spec touches, and ask for a plan: files to change, steps in order, tests to add, risks. Check the plan against the spec yourself. If it depends on a decision the spec does not settle, report `blocked_decision` instead of guessing.
2. Implement: delegate the plan to the worker (`{{WORKER_AGENT}}`) one step, or a few related steps, at a time, with tests for the new behavior. Check the working tree after each delegation.
3. Test: run `{{TEST_COMMAND}}` yourself. When it fails, send the failure back to the worker.
4. Review: delegate to the reviewer (`{{REVIEWER_AGENT}}`) a read-only review of the whole working tree against the acceptance criteria of the spec. When it finds problems, run a fix round: the worker fixes them, you run the tests again, and the reviewer checks the fixes.
5. Call `chain_report` for the item.

{{DELEGATION_RULES}}

## Specs

{{SPECS}}

{{PREVIOUS_ATTEMPTS}}{{NOTES}}{{CLOSING_RULES}}

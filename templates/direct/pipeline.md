# Chain batch: {{ITEM_IDS}}

This is an autonomous session of the pi-backlog-chain extension. Nobody is watching: work through the batch below on your own, then report each item with the `chain_report` tool.

## Items

{{ITEMS}}

## How to work (mode: pipeline)

These are small or medium items with real code. Handle them one at a time, in order:

1. Analyse: read the spec below and the code it touches, and find the existing patterns to follow.
2. Implement: make the change, with tests for the new behavior.
3. Test: run `{{TEST_COMMAND}}` and fix failures until it passes.
4. Review: read your own diff against the spec's acceptance criteria and fix what is missing.
5. Call `chain_report` for the item, then move to the next one.

## Specs

{{SPECS}}

{{PREVIOUS_ATTEMPTS}}{{NOTES}}{{CLOSING_RULES}}

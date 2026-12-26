# Chain batch: {{ITEM_IDS}}

This is an autonomous session of the pi-backlog-chain extension. Nobody is watching: work through the item below on your own, then report it with the `chain_report` tool.

## Items

{{ITEMS}}

## How to work (mode: heavy)

This is a large or cross-cutting item. Plan before you change anything:

1. Plan: read the spec below and explore the code it touches. Write a short plan: files to change, steps in order, tests to add, risks. If the plan depends on a decision the spec does not settle, report `blocked_decision` instead of guessing.
2. Implement the plan step by step, with tests for the new behavior.
3. Test: run `{{TEST_COMMAND}}` and fix failures until it passes.
4. Review: read your whole diff against the spec's acceptance criteria and fix what is missing.
5. Call `chain_report` for the item.

## Specs

{{SPECS}}

{{PREVIOUS_ATTEMPTS}}{{NOTES}}{{CLOSING_RULES}}

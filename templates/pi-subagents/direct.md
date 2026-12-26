# Chain batch: {{ITEM_IDS}}

This is an autonomous session of the pi-backlog-chain extension. Nobody is watching: work through the batch below on your own, delegating the changes to subagents, then report each item with the `chain_report` tool.

## Items

{{ITEMS}}

## How to work (mode: direct)

These are trivial changes: documentation, copy, configuration. For each item, in order:

1. Read its spec below.
2. Delegate the change to one worker (`{{WORKER_AGENT}}`): give it the spec and ask for the smallest change that satisfies it. No analyst and no reviewer for this mode.
3. Run the tests yourself with `{{TEST_COMMAND}}`. When they fail because of the change, send the failure back to the worker once more.
4. Call `chain_report` for the item, then move to the next one.

{{DELEGATION_RULES}}

## Specs

{{SPECS}}

{{PREVIOUS_ATTEMPTS}}{{NOTES}}{{CLOSING_RULES}}

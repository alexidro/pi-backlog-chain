import type { Executor } from "./config.ts";
import type { Item, Mode } from "./item.ts";
import type { ItemState } from "./state.ts";

/** What an executor needs to write the first message of a batch session. */
export interface KickoffInput {
  readonly batch: readonly Item[];
  /** Full text of each batch item's spec file, by item id. */
  readonly specs: ReadonlyMap<string, string>;
  /** Specs folder relative to the project root, as configured. */
  readonly specsDir: string;
  readonly testCommand: string;
  /** Text of the template at `templatePath(batchMode(batch))`. */
  readonly template: string;
  /** State entries of the batch items before the batch started, by item id; used for the previous attempts. */
  readonly previous?: ReadonlyMap<string, ItemState>;
}

/**
 * Who does the work of a batch session. Each executor is one adapter; selection, state and reports do not
 * depend on which one runs.
 */
export interface ExecutorAdapter {
  readonly name: Exclude<Executor, "auto">;
  /** Kickoff template for an item mode, relative to the package's `templates/` folder. */
  templatePath(mode: Mode): string;
  kickoff(input: KickoffInput): string;
}

export type ExecutorChoice =
  | { readonly ok: true; readonly adapter: ExecutorAdapter }
  | { readonly ok: false; readonly error: string };

/** Replaces every `{{NAME}}` placeholder. A placeholder without a value throws, so a template typo never ships. */
export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{\{([A-Z_]+)\}\}/g, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`kickoff template: no value for {{${name}}}`);
    return value;
  });
}

/** The mode of a batch: selection never mixes modes, so it is the mode of its first item. */
export function batchMode(batch: readonly Item[]): Mode {
  const [first] = batch;
  if (!first) throw new Error("a batch needs at least one item");
  return first.mode;
}

function itemTable(batch: readonly Item[]): string {
  const rows = batch.map((item) =>
    [
      item.id,
      item.size,
      item.area,
      item.mode,
      String(item.priority),
      item.deps.length > 0 ? item.deps.join(", ") : "none",
      item.manualCheck ? "yes" : "no",
    ].join(" | "),
  );
  return [
    "| Item | Size | Area | Mode | Priority | Deps | Manual check |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row} |`),
  ].join("\n");
}

function specSections(input: KickoffInput): string {
  return input.batch
    .map((item) => {
      const text = input.specs.get(item.id);
      if (text === undefined) throw new Error(`kickoff: no spec text for ${item.id}`);
      return `<spec id="${item.id}" path="${input.specsDir}/${item.id}.md">\n${text.trimEnd()}\n</spec>`;
    })
    .join("\n\n");
}

const code = (text: string) => `\`${text}\``;

/**
 * What the earlier attempts of the batch items left behind: the reason they did not pass, the findings to address
 * and the branch with their changes. Items without a branch or findings are left out; empty when none has any.
 */
export function previousAttempts(input: KickoffInput): string {
  const sections = input.batch.flatMap((item) => {
    const entry = input.previous?.get(item.id);
    if (!entry || (!entry.failedBranch && (entry.findings ?? []).length === 0)) return [];
    const lines = [`- ${item.id}, attempt ${entry.attempts}, ended as ${code(entry.status)}${entry.reason ? `: ${entry.reason}` : ""}`];
    if (entry.failedBranch) {
      lines.push(`  - Its changes are saved on the branch ${code(entry.failedBranch)}; the working tree does not contain them.`);
    }
    for (const finding of entry.findings ?? []) {
      lines.push(`  - Finding: ${finding.replace(/\n/g, "\n    ")}`);
    }
    return [lines.join("\n")];
  });
  if (sections.length === 0) return "";
  return [
    "## Previous attempts",
    "",
    "Earlier attempts at these items were not accepted. Address every finding this time.",
    "",
    ...sections,
    "",
    "",
  ].join("\n");
}

/** The rules every batch session follows to close its items, whatever the executor and mode. */
export function closingRules(batch: readonly Item[]): string {
  const ids = batch.map((item) => item.id).join(", ");
  return [
    "## Closing rules",
    "",
    `- Call the ${code("chain_report")} tool exactly once for each item of this batch (${ids}), when the item is finished or cannot go on. Fill every field: ${code("item")}, ${code("status")}, ${code("summary")}, ${code("decisions")}, ${code("manual_checks")}, ${code("open_questions")}, ${code("files")}; use an empty list when there is nothing to put in it.`,
    `- ${code("status")} is one of:`,
    `  - ${code("done")}: implemented and the tests pass, nothing left for the operator to check.`,
    `  - ${code("built_awaiting_check")}: implemented and the tests pass, but the operator must check something by hand. Items with manual check "yes" are always recorded this way.`,
    `  - ${code("blocked_decision")}: the item needs an operator decision or answer before it can be implemented. Put the questions in ${code("open_questions")} and stop working on that item.`,
    `  - ${code("failed")}: the item could not be completed (technical error, tests still failing). Explain the cause in ${code("summary")}.`,
    `- List every check the operator must do by hand in ${code("manual_checks")}, not only in the summary. A ${code("done")} report that lists manual checks is recorded as ${code("built_awaiting_check")}.`,
    `- Nobody answers questions during the session: when you need the operator, report ${code("blocked_decision")} instead of asking and waiting.`,
    "- Do not commit, stage or push: the chain extension handles commits. Leave your changes in the working tree.",
    `- After a ${code("done")} or ${code("built_awaiting_check")} report the extension runs the tests and an independent review, then commits the item. When it rejects the item, or the item is reported ${code("blocked_decision")} or ${code("failed")}, its changes are saved on a branch and the working tree is reset to the last commit: do not retry that item in this session, move on to the next one.`,
    "- Work only on the items of this batch: do not implement other items and do not edit their specs.",
    `- An item without a valid ${code("chain_report")} when the session ends counts as a failed attempt. After the last report, end your turn with a short summary: the extension then opens the next session.`,
  ].join("\n");
}

/** Placeholder values shared by every executor's templates. */
export function kickoffValues(input: KickoffInput): Record<string, string> {
  return {
    ITEM_IDS: input.batch.map((item) => item.id).join(", "),
    ITEMS: itemTable(input.batch),
    SPECS: specSections(input),
    PREVIOUS_ATTEMPTS: previousAttempts(input),
    TEST_COMMAND: input.testCommand,
    CLOSING_RULES: closingRules(input.batch),
  };
}

/** The chain session implements the items itself, without subagents. */
export const directExecutor: ExecutorAdapter = {
  name: "direct",
  templatePath: (mode) => `direct/${mode}.md`,
  kickoff: (input) => renderTemplate(input.template, kickoffValues(input)),
};

/**
 * Picks the executor for the configured `executor` among the available adapters, in order of preference.
 * `auto` takes the first available one; a forced executor must be available.
 */
export function resolveExecutor(
  configured: Executor,
  available: readonly ExecutorAdapter[] = [directExecutor],
): ExecutorChoice {
  const adapter = configured === "auto" ? available[0] : available.find((candidate) => candidate.name === configured);
  if (adapter) return { ok: true, adapter };
  const names = available.map((candidate) => candidate.name).join(", ") || "none";
  return { ok: false, error: `executor "${configured}" is not supported yet (available: ${names})` };
}

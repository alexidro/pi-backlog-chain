import { describe, expect, it } from "vitest";
import directTemplate from "../templates/direct/direct.md?raw";
import heavyTemplate from "../templates/direct/heavy.md?raw";
import pipelineTemplate from "../templates/direct/pipeline.md?raw";
import subagentsDirectTemplate from "../templates/pi-subagents/direct.md?raw";
import subagentsHeavyTemplate from "../templates/pi-subagents/heavy.md?raw";
import subagentsPipelineTemplate from "../templates/pi-subagents/pipeline.md?raw";
import {
  batchMode,
  closingRules,
  delegationRules,
  directExecutor,
  kickoffValues,
  operatorNotes,
  piSubagentsExecutor,
  previousAttempts,
  renderTemplate,
  resolveExecutor,
  type ExecutorAdapter,
  type KickoffInput,
} from "../src/executor.ts";
import { MODES, type Mode } from "../src/item.ts";
import { REPORT_STATUSES } from "../src/report.ts";
import { item } from "./helpers.ts";

const SHIPPED_TEMPLATES: Readonly<Record<Mode, string>> = {
  direct: directTemplate,
  pipeline: pipelineTemplate,
  heavy: heavyTemplate,
};

const SUBAGENTS_TEMPLATES: Readonly<Record<Mode, string>> = {
  direct: subagentsDirectTemplate,
  pipeline: subagentsPipelineTemplate,
  heavy: subagentsHeavyTemplate,
};

const agents = { analyst: "my-scout", worker: "my-worker", reviewer: "my-reviewer" };

const batch = [
  item("DOC-1", { mode: "direct", size: "S", area: "docs", priority: 1 }),
  item("DOC-2", { mode: "direct", size: "S", area: "docs", deps: ["DOC-0"], manualCheck: true }),
];

const input = (overrides: Partial<KickoffInput> = {}): KickoffInput => ({
  batch,
  specs: new Map([
    ["DOC-1", "---\nsize: S\n---\n\n# DOC-1: Fix the typo\n\nBody one.\n"],
    ["DOC-2", "# DOC-2: Reword the intro\n\nBody {{TWO}}.\n"],
  ]),
  specsDir: "docs/specs",
  testCommand: "npm test",
  agents,
  template: "{{ITEM_IDS}}\n{{ITEMS}}\n{{SPECS}}\n{{TEST_COMMAND}}\n{{CLOSING_RULES}}",
  ...overrides,
});

describe("renderTemplate", () => {
  it("replaces every placeholder, also repeated ones", () => {
    expect(renderTemplate("{{A}} and {{B}}, {{A}}", { A: "x", B: "y" })).toBe("x and y, x");
  });

  it("does not expand placeholders inside values", () => {
    expect(renderTemplate("{{A}}", { A: "{{B}}" })).toBe("{{B}}");
  });

  it("throws on a placeholder without a value", () => {
    expect(() => renderTemplate("{{A}} {{MISSING}}", { A: "x" })).toThrow("kickoff template: no value for {{MISSING}}");
  });
});

describe("batchMode", () => {
  it("is the mode of the first item", () => {
    expect(batchMode([item("A", { mode: "heavy" })])).toBe("heavy");
  });

  it("throws on an empty batch", () => {
    expect(() => batchMode([])).toThrow("a batch needs at least one item");
  });
});

describe("resolveExecutor", () => {
  it("takes pi-subagents for auto when it is detected", () => {
    expect(resolveExecutor("auto", true)).toEqual({ ok: true, adapter: piSubagentsExecutor });
  });

  it("falls back to direct for auto when pi-subagents is not detected", () => {
    expect(resolveExecutor("auto", false)).toEqual({ ok: true, adapter: directExecutor });
  });

  it("uses pi-subagents when forced and detected", () => {
    expect(resolveExecutor("pi-subagents", true)).toEqual({ ok: true, adapter: piSubagentsExecutor });
  });

  it("refuses a forced pi-subagents that is not detected, telling the operator what to do", () => {
    const choice = resolveExecutor("pi-subagents", false);

    expect(choice.ok).toBe(false);
    expect(choice).toMatchObject({ error: expect.stringContaining("pi-subagents was not detected") });
    expect(choice).toMatchObject({ error: expect.stringContaining('set executor to "auto" or "direct"') });
  });

  it("uses direct when forced, even when pi-subagents is detected", () => {
    expect(resolveExecutor("direct", true)).toEqual({ ok: true, adapter: directExecutor });
    expect(resolveExecutor("direct", false)).toEqual({ ok: true, adapter: directExecutor });
  });
});

describe("directExecutor", () => {
  it("has one template per item mode", () => {
    expect(MODES.map((mode) => directExecutor.templatePath(mode))).toEqual([
      "direct/direct.md",
      "direct/pipeline.md",
      "direct/heavy.md",
    ]);
  });

  it("fills the template with ids, metadata, specs, test command and closing rules", () => {
    const text = directExecutor.kickoff(input());

    expect(text).toBe(
      [
        "DOC-1, DOC-2",
        "| Item | Size | Area | Mode | Priority | Deps | Manual check |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| DOC-1 | S | docs | direct | 1 | none | no |",
        "| DOC-2 | S | docs | direct | 3 | DOC-0 | yes |",
        '<spec id="DOC-1" path="docs/specs/DOC-1.md">',
        "---\nsize: S\n---\n\n# DOC-1: Fix the typo\n\nBody one.",
        "</spec>",
        "",
        '<spec id="DOC-2" path="docs/specs/DOC-2.md">',
        "# DOC-2: Reword the intro\n\nBody {{TWO}}.",
        "</spec>",
        "npm test",
        closingRules(batch),
      ].join("\n"),
    );
  });

  it("throws when a spec text is missing", () => {
    expect(() => directExecutor.kickoff(input({ specs: new Map([["DOC-1", "x"]]) }))).toThrow(
      "kickoff: no spec text for DOC-2",
    );
  });

  it.each(MODES)("renders the shipped %s template with every value", (mode) => {
    const text = directExecutor.kickoff(input({ template: SHIPPED_TEMPLATES[mode] }));

    expect(text).not.toMatch(/\{\{(?!TWO\}\})[A-Z_]+\}\}/);
    expect(text).toContain(`How to work (mode: ${mode})`);
    expect(text).toContain("# Chain batch: DOC-1, DOC-2");
    expect(text).toContain("`npm test`");
    expect(text).toContain(kickoffValues(input()).SPECS);
    expect(text).toContain(closingRules(batch));
  });

  it.each(MODES)("puts the previous attempts of the shipped %s template between the specs and the rules", (mode) => {
    const previous = new Map([
      ["DOC-1", { status: "failed" as const, attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z", findings: ["typo left"] }],
    ]);
    const values = kickoffValues(input({ previous }));
    const text = directExecutor.kickoff(input({ template: SHIPPED_TEMPLATES[mode], previous }));

    expect(text).toContain(`</spec>\n\n${values.PREVIOUS_ATTEMPTS}## Closing rules`);
  });

  it.each(MODES)("puts the operator notes of the shipped %s template after the previous attempts", (mode) => {
    const previous = new Map([
      ["DOC-1", { status: "failed" as const, attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z", findings: ["typo left"] }],
    ]);
    const notes = new Map([["DOC-2", "## 2026-12-11T19:30:00.000Z\n\nkeep the British spelling\n"]]);
    const values = kickoffValues(input({ previous, notes }));
    const text = directExecutor.kickoff(input({ template: SHIPPED_TEMPLATES[mode], previous, notes }));

    expect(text).toContain(`</spec>\n\n${values.PREVIOUS_ATTEMPTS}${values.NOTES}## Closing rules`);
  });

  it.each(MODES)("leaves no gap in the shipped %s template without previous attempts", (mode) => {
    const text = directExecutor.kickoff(input({ template: SHIPPED_TEMPLATES[mode] }));

    expect(text).toContain("</spec>\n\n## Closing rules");
  });
});

describe("piSubagentsExecutor", () => {
  it("has one template per item mode", () => {
    expect(MODES.map((mode) => piSubagentsExecutor.templatePath(mode))).toEqual([
      "pi-subagents/direct.md",
      "pi-subagents/pipeline.md",
      "pi-subagents/heavy.md",
    ]);
  });

  it.each(MODES)("renders the shipped %s template with every value", (mode) => {
    const text = piSubagentsExecutor.kickoff(input({ template: SUBAGENTS_TEMPLATES[mode] }));

    expect(text).not.toMatch(/\{\{(?!TWO\}\})[A-Z_]+\}\}/);
    expect(text).toContain(`How to work (mode: ${mode})`);
    expect(text).toContain("# Chain batch: DOC-1, DOC-2");
    expect(text).toContain("`npm test`");
    expect(text).toContain(kickoffValues(input()).SPECS);
    expect(text).toContain(delegationRules(agents, "npm test"));
    expect(text).toContain(closingRules(batch));
  });

  it("names the configured worker agent in every mode and the analyst and reviewer where the mode uses them", () => {
    const text = (mode: Mode) => piSubagentsExecutor.kickoff(input({ template: SUBAGENTS_TEMPLATES[mode] }));
    const workflow = (mode: Mode) => text(mode).split("## Working with subagents")[0] as string;

    for (const mode of MODES) expect(workflow(mode)).toContain("`my-worker`");
    for (const mode of ["pipeline", "heavy"] as const) {
      expect(workflow(mode)).toContain("`my-scout`");
      expect(workflow(mode)).toContain("`my-reviewer`");
    }
    expect(workflow("direct")).not.toContain("`my-scout`");
    expect(workflow("direct")).not.toContain("`my-reviewer`");
  });

  it.each(MODES)("puts the previous attempts of the shipped %s template between the specs and the rules", (mode) => {
    const previous = new Map([
      ["DOC-1", { status: "failed" as const, attempts: 1, updatedAt: "2026-12-11T19:30:00.000Z", findings: ["typo left"] }],
    ]);
    const values = kickoffValues(input({ previous }));
    const text = piSubagentsExecutor.kickoff(input({ template: SUBAGENTS_TEMPLATES[mode], previous }));

    expect(text).toContain(`</spec>\n\n${values.PREVIOUS_ATTEMPTS}## Closing rules`);
  });

  it.each(MODES)("puts the operator notes of the shipped %s template before the rules", (mode) => {
    const notes = new Map([["DOC-1", "## 2026-12-11T19:30:00.000Z\n\nuse the v2 API\n"]]);
    const values = kickoffValues(input({ notes }));
    const text = piSubagentsExecutor.kickoff(input({ template: SUBAGENTS_TEMPLATES[mode], notes }));

    expect(text).toContain(`</spec>\n\n${values.NOTES}## Closing rules`);
  });
});

describe("operatorNotes", () => {
  it("is empty when no batch item has notes", () => {
    expect(operatorNotes(input())).toBe("");
    expect(operatorNotes(input({ notes: new Map([["OTHER-1", "x"]]) }))).toBe("");
  });

  it("lists the notes of each item in batch order, ending with a blank line before the rules", () => {
    const notes = new Map([
      ["DOC-2", "## t2\n\nsecond\n"],
      ["DOC-1", "## t1\n\nfirst\n"],
    ]);

    expect(operatorNotes(input({ notes }))).toBe(
      [
        "## Operator notes",
        "",
        "The operator gave these notes while earlier sessions worked on these items. They refine the specs: follow them.",
        "",
        '<notes id="DOC-1">\n## t1\n\nfirst\n</notes>\n\n<notes id="DOC-2">\n## t2\n\nsecond\n</notes>',
        "",
        "",
      ].join("\n"),
    );
  });
});

describe("delegationRules", () => {
  const rules = delegationRules(agents, "npm test");

  it("names the agent of each role", () => {
    expect(rules).toContain("the analyst is the agent `my-scout`, the worker is `my-worker` and the reviewer is `my-reviewer`");
  });

  it("tells the orchestrator to call subagents_enable first when subagent is not active, and to wait for the next request", () => {
    expect(rules).toContain("When `subagent` is not among them, call `subagents_enable` first");
    expect(rules).toContain("takes effect on your next request");
  });

  it("launches every child in the foreground with a fresh context, never a fork of the orchestrator", () => {
    expect(rules).toContain('subagent({ agent: "<agent>", task: "<task text>", context: "fresh", async: false })');
    expect(rules).toContain('Always pass `context: "fresh"`');
  });

  it("puts the chain constraints in the task text of the children and keeps chain_report for the orchestrator", () => {
    expect(rules).toContain("Put these rules in the task text of every child that edits files: do not commit, stage or push");
    expect(rules).toContain("run `npm test`");
    expect(rules).toContain("do not call `chain_report`");
    expect(rules).toContain("Only you call `chain_report`");
  });

  it("reports the item failed instead of implementing it when subagents cannot run", () => {
    expect(rules).toContain("do not implement the item yourself: report it `failed`");
  });
});

describe("previousAttempts", () => {
  const T0 = "2026-12-11T19:30:00.000Z";

  it("is empty without earlier attempts or with nothing to report from them", () => {
    expect(previousAttempts(input())).toBe("");
    expect(
      previousAttempts(input({ previous: new Map([["DOC-1", { status: "failed", attempts: 1, updatedAt: T0, reason: "x" }]]) })),
    ).toBe("");
  });

  it("lists the reason, the saved branch and the findings of each item, in batch order", () => {
    const previous = new Map([
      [
        "DOC-2",
        {
          status: "failed" as const,
          attempts: 2,
          updatedAt: T0,
          reason: "final review requested changes: intro too long",
          findings: ["intro too long", "Test output:\nline one\nline two"],
          failedBranch: "chain/failed/DOC-2-2",
        },
      ],
      ["DOC-1", { status: "blocked_decision" as const, attempts: 1, updatedAt: T0, failedBranch: "chain/failed/DOC-1-1" }],
    ]);

    expect(previousAttempts(input({ previous }))).toBe(
      [
        "## Previous attempts",
        "",
        "Earlier attempts at these items were not accepted. Address every finding this time.",
        "",
        "- DOC-1, attempt 1, ended as `blocked_decision`",
        "  - Its changes are saved on the branch `chain/failed/DOC-1-1`; the working tree does not contain them.",
        "- DOC-2, attempt 2, ended as `failed`: final review requested changes: intro too long",
        "  - Its changes are saved on the branch `chain/failed/DOC-2-2`; the working tree does not contain them.",
        "  - Finding: intro too long",
        "  - Finding: Test output:",
        "    line one",
        "    line two",
        "",
        "",
      ].join("\n"),
    );
  });
});

describe("closingRules", () => {
  const rules = closingRules(batch);

  it("asks for one chain_report per batch item with every field", () => {
    expect(rules).toContain("`chain_report` tool exactly once for each item of this batch (DOC-1, DOC-2)");
    for (const field of ["item", "status", "summary", "decisions", "manual_checks", "open_questions", "files"]) {
      expect(rules).toContain(`\`${field}\``);
    }
  });

  it("explains every reportable status", () => {
    for (const status of REPORT_STATUSES) expect(rules).toContain(`\`${status}\`:`);
    expect(rules).not.toContain("in_progress");
  });

  it("says a done report with manual checks is recorded as built_awaiting_check", () => {
    expect(rules).toContain("A `done` report that lists manual checks is recorded as `built_awaiting_check`.");
  });

  it("says the extension verifies, commits or saves and resets, and that rejected items are not retried", () => {
    expect(rules).toContain("the extension runs the tests and an independent review, then commits the item");
    expect(rules).toContain("its changes are saved on a branch and the working tree is reset to the last commit");
    expect(rules).toContain("do not retry that item in this session");
  });

  it("forbids commits and work outside the batch", () => {
    expect(rules).toContain("Do not commit");
    expect(rules).toContain("Work only on the items of this batch");
  });
});

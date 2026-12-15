import { describe, expect, it } from "vitest";
import directTemplate from "../templates/direct/direct.md?raw";
import heavyTemplate from "../templates/direct/heavy.md?raw";
import pipelineTemplate from "../templates/direct/pipeline.md?raw";
import {
  batchMode,
  closingRules,
  directExecutor,
  kickoffValues,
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
  it("falls back to direct for auto", () => {
    expect(resolveExecutor("auto")).toEqual({ ok: true, adapter: directExecutor });
  });

  it("uses direct when forced", () => {
    expect(resolveExecutor("direct")).toEqual({ ok: true, adapter: directExecutor });
  });

  it("refuses pi-subagents, which has no adapter yet", () => {
    expect(resolveExecutor("pi-subagents")).toEqual({
      ok: false,
      error: 'executor "pi-subagents" is not supported yet (available: direct)',
    });
  });

  it("prefers the first available adapter for auto", () => {
    const other: ExecutorAdapter = { ...directExecutor, name: "pi-subagents" };

    expect(resolveExecutor("auto", [other, directExecutor])).toEqual({ ok: true, adapter: other });
    expect(resolveExecutor("direct", [other, directExecutor])).toEqual({ ok: true, adapter: directExecutor });
  });

  it("fails when nothing is available", () => {
    expect(resolveExecutor("auto", [])).toEqual({ ok: false, error: 'executor "auto" is not supported yet (available: none)' });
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

  it.each(MODES)("leaves no gap in the shipped %s template without previous attempts", (mode) => {
    const text = directExecutor.kickoff(input({ template: SHIPPED_TEMPLATES[mode] }));

    expect(text).toContain("</spec>\n\n## Closing rules");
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

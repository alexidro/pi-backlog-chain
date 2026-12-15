import { describe, expect, it } from "vitest";
import reviewTemplate from "../templates/review.md?raw";
import type { GitResult } from "../src/git.ts";
import {
  MAX_DIFF_CHARS,
  MAX_TEST_FINDING_CHARS,
  NO_CHANGES_REASON,
  REVIEWER_MESSAGE,
  decide,
  parseVerdict,
  reviewPolicy,
  reviewerArgs,
  reviewerPrompt,
  reviewerVerdict,
  testCommandArgs,
  truncateEnd,
  truncateStart,
  verifyItem,
  type TestRun,
  type Verdict,
  type VerificationSteps,
} from "../src/verification.ts";
import { fakeGit } from "./helpers.ts";

const passing: TestRun = { command: "npm test", code: 0, killed: false, output: "12 passed" };
const failing: TestRun = { command: "npm test", code: 1, killed: false, output: "1 failed: login rejects bad passwords" };
const approved: Verdict = { approved: true, findings: [] };
const changes: Verdict = { approved: false, findings: ["missing test for the timeout", "wrong error text"] };

describe("reviewerArgs", () => {
  it("runs a read-only, sessionless print-mode Pi with the prompt as a file", () => {
    expect(reviewerArgs({ enabled: true }, "/p/.pi/chain/verification/A-1-review.md")).toEqual([
      "-p",
      "--no-session",
      "--tools",
      "read,grep,find,ls",
      "@/p/.pi/chain/verification/A-1-review.md",
      REVIEWER_MESSAGE,
    ]);
  });

  it("passes the configured model and thinking level", () => {
    const args = reviewerArgs({ enabled: true, model: "anthropic/claude-sonnet-4-5", thinking: "high" }, "r.md");

    expect(args).toEqual([
      "-p",
      "--no-session",
      "--tools",
      "read,grep,find,ls",
      "--model",
      "anthropic/claude-sonnet-4-5",
      "--thinking",
      "high",
      "@r.md",
      REVIEWER_MESSAGE,
    ]);
  });
});

describe("testCommandArgs", () => {
  it("runs the test command through sh -c", () => {
    expect(testCommandArgs("npm run lint && npm test")).toEqual({ command: "sh", args: ["-c", "npm run lint && npm test"] });
  });
});

describe("truncation", () => {
  it("keeps short texts as they are", () => {
    expect(truncateEnd("abc", 3)).toBe("abc");
    expect(truncateStart("abc", 3)).toBe("abc");
  });

  it("cuts long texts with a visible marker", () => {
    expect(truncateEnd("abcdef", 2)).toBe("ab\n[... 4 more characters truncated ...]");
    expect(truncateStart("abcdef", 2)).toBe("[... 4 earlier characters truncated ...]\nef");
  });
});

describe("reviewerPrompt", () => {
  const input = { id: "AUTH-1", spec: "# AUTH-1: Login {{X}}\n", diff: "+login()\n", test: passing };

  it("fills the shipped template with the spec, the test output and the diff", () => {
    const prompt = reviewerPrompt(reviewTemplate, input);

    expect(prompt).not.toMatch(/\{\{(?!X\}\})[A-Z_]+\}\}/);
    expect(prompt).toContain('<spec id="AUTH-1">\n# AUTH-1: Login {{X}}\n</spec>');
    expect(prompt).toContain("Command: `npm test`");
    expect(prompt).toContain("<test-output>\n12 passed\n</test-output>");
    expect(prompt).toContain("<diff>\n+login()\n</diff>");
    expect(prompt).toContain("VERDICT: <approved or changes>");
  });

  it("truncates a huge diff with a marker", () => {
    const prompt = reviewerPrompt(reviewTemplate, { ...input, diff: "x".repeat(MAX_DIFF_CHARS + 10) });

    expect(prompt).toContain("[... 10 more characters truncated ...]");
  });

  it("has no verdict line the parser would accept", () => {
    expect(parseVerdict(reviewerPrompt(reviewTemplate, input)).findings).toEqual([
      "the final reviewer gave no verdict line (VERDICT: approved|changes)",
    ]);
  });
});

describe("parseVerdict", () => {
  it("reads an approval, with optional findings", () => {
    expect(parseVerdict("Looks good.\n\nVERDICT: approved\nFINDINGS:\n")).toEqual(approved);
    expect(parseVerdict("VERDICT: approved\nFINDINGS:\n- nit: rename x")).toEqual({ approved: true, findings: ["nit: rename x"] });
  });

  it("reads requested changes with their findings, tolerating case and spaces", () => {
    const answer = "Some notes\n  verdict:  Changes  \nFINDINGS:\n- missing test for the timeout\n-   wrong error text\nnot a finding\n";

    expect(parseVerdict(answer)).toEqual(changes);
  });

  it.each([
    ["an empty answer", "", "the final reviewer gave no verdict line (VERDICT: approved|changes)"],
    ["no verdict line", "All fine, approved!", "the final reviewer gave no verdict line (VERDICT: approved|changes)"],
    ["a garbled verdict", "VERDICT: approved | changes", "the final reviewer gave no verdict line (VERDICT: approved|changes)"],
    ["a decorated verdict", "**VERDICT: approved**", "the final reviewer gave no verdict line (VERDICT: approved|changes)"],
    ["two verdicts", "VERDICT: approved\nVERDICT: changes\nFINDINGS:\n- x", "the final reviewer gave more than one verdict line"],
    ["changes without findings", "VERDICT: changes\nFINDINGS:\n", "the final reviewer requested changes without listing findings"],
  ])("rejects %s", (_name, answer, finding) => {
    expect(parseVerdict(answer)).toEqual({ approved: false, findings: [finding] });
  });
});

describe("reviewerVerdict", () => {
  it("parses the answer of a successful run", () => {
    expect(reviewerVerdict({ code: 0, killed: false, stdout: "VERDICT: approved", stderr: "" })).toEqual(approved);
  });

  it("rejects a killed or failing reviewer", () => {
    expect(reviewerVerdict({ code: 143, killed: true, stdout: "VERDICT: approved", stderr: "" })).toEqual({
      approved: false,
      findings: ["the final reviewer was stopped before answering (timeout or abort)"],
    });
    expect(reviewerVerdict({ code: 1, killed: false, stdout: "", stderr: "No API key\n" })).toEqual({
      approved: false,
      findings: ["the final reviewer exited with code 1: No API key"],
    });
  });
});

describe("reviewPolicy", () => {
  it("keeps the review on by default with every executor", () => {
    expect(reviewPolicy({ enabled: true }, "direct")).toEqual({ enabled: true });
    expect(reviewPolicy({ enabled: true }, "pi-subagents")).toEqual({ enabled: true });
  });

  it("turns the review off only with pi-subagents", () => {
    expect(reviewPolicy({ enabled: false }, "pi-subagents")).toEqual({ enabled: false });
  });

  it("keeps the review on with direct and warns that the setting is ignored", () => {
    expect(reviewPolicy({ enabled: false }, "direct")).toEqual({
      enabled: true,
      warning: "review.enabled: false is ignored with the direct executor: the final review stays on",
    });
  });
});

describe("decide", () => {
  it("commits when the tests pass and the review approves or is off", () => {
    expect(decide(passing, approved)).toEqual({ kind: "commit" });
    expect(decide(passing, undefined)).toEqual({ kind: "commit" });
  });

  it("fails with the reviewer's findings when it requests changes", () => {
    expect(decide(passing, changes)).toEqual({
      kind: "fail",
      reason: "final review requested changes: missing test for the timeout",
      findings: changes.findings,
    });
  });

  it("fails on failing tests whatever the review says, with the output tail as finding", () => {
    const expected = {
      kind: "fail",
      reason: "tests failed: `npm test` exited with code 1",
      findings: ["Test output:\n1 failed: login rejects bad passwords"],
    };

    expect(decide(failing, approved)).toEqual(expected);
    expect(decide(failing, undefined)).toEqual(expected);
  });

  it("fails on killed tests and keeps only the end of a long output", () => {
    const decision = decide({ ...passing, killed: true, code: 143, output: `${"x".repeat(MAX_TEST_FINDING_CHARS)}END` }, undefined);

    expect(decision).toMatchObject({ kind: "fail", reason: "tests failed: `npm test` was stopped (timeout, abort or too much output)" });
    expect(decision.kind === "fail" && decision.findings[0]).toMatch(/^Test output:\n\[\.\.\. 3 earlier characters truncated \.\.\.\]\nx+END$/);
  });
});

describe("verifyItem", () => {
  const item = { id: "AUTH-1", summary: "Add login\nmore", attempt: 2 };

  /** A repository with staged changes, HEAD at `newhead` after a commit. */
  const repo = (overrides: (args: readonly string[]) => Partial<GitResult> | undefined = () => undefined) =>
    fakeGit((args) => {
      const override = overrides(args);
      if (override) return override;
      if (args[1] === "--is-inside-work-tree") return { stdout: "true\n" };
      if (args[0] === "diff" && args.includes("--quiet")) return { code: 1 };
      if (args[0] === "diff") return { stdout: "+login()\n" };
      if (args[0] === "rev-parse" && args[1] === "HEAD") return { stdout: "newhead\n" };
      if (args[0] === "write-tree") return { stdout: "tree\n" };
      if (args[0] === "commit-tree") return { stdout: "saved\n" };
      if (args[0] === "rev-parse" && args.at(-1)?.startsWith("refs/heads/")) return { code: 1 };
      return undefined;
    });

  const steps = (git: VerificationSteps["git"], overrides: Partial<VerificationSteps> = {}) => {
    const reviewed: string[] = [];
    const value: VerificationSteps = {
      git,
      excluded: [".pi/chain"],
      runTests: async () => passing,
      review: async (diff) => {
        reviewed.push(diff);
        return approved;
      },
      aborted: () => false,
      ...overrides,
    };
    return { steps: value, reviewed };
  };

  it("commits an approved item with its summary's first line", async () => {
    const { git, calls } = repo();
    const { steps: s, reviewed } = steps(git);

    expect(await verifyItem(item, s)).toEqual({ kind: "passed", commit: "newhead" });
    expect(reviewed).toEqual(["+login()"]);
    expect(calls).toContainEqual(["commit", "-q", "-m", "AUTH-1: Add login"]);
    expect(calls.some((args) => args[0] === "clean")).toBe(false);
  });

  it("commits without asking the reviewer when the review is off", async () => {
    const { git } = repo();
    const { steps: s } = steps(git, { review: undefined });

    expect(await verifyItem(item, s)).toEqual({ kind: "passed", commit: "newhead" });
  });

  it("saves and cleans a rejected item, with the findings", async () => {
    const { git, calls } = repo();
    const { steps: s } = steps(git, { review: async () => changes });

    expect(await verifyItem(item, s)).toEqual({
      kind: "failed",
      reason: "final review requested changes: missing test for the timeout",
      findings: changes.findings,
      failedBranch: "chain/failed/AUTH-1-2",
    });
    expect(calls.some((args) => args[0] === "commit")).toBe(false);
    expect(calls.map((args) => args[0])).toContain("clean");
  });

  it("skips the reviewer when the tests fail", async () => {
    const { git } = repo();
    const { steps: s, reviewed } = steps(git, { runTests: async () => failing });

    expect(await verifyItem(item, s)).toMatchObject({ kind: "failed", reason: "tests failed: `npm test` exited with code 1" });
    expect(reviewed).toEqual([]);
  });

  it("counts a failing commit as a failed attempt and saves the changes", async () => {
    const { git } = repo((args) => (args[0] === "commit" ? { code: 1, stderr: "pre-commit hook failed" } : undefined));
    const { steps: s } = steps(git);

    expect(await verifyItem(item, s)).toEqual({
      kind: "failed",
      reason: "git commit failed: pre-commit hook failed",
      findings: ["git commit failed: pre-commit hook failed"],
      failedBranch: "chain/failed/AUTH-1-2",
    });
  });

  it("fails an accepted report with nothing to commit, without tests or review", async () => {
    const { git } = repo((args) => (args[0] === "diff" && args.includes("--quiet") ? { code: 0 } : undefined));
    let tested = false;
    const { steps: s } = steps(git, {
      runTests: async () => {
        tested = true;
        return passing;
      },
    });

    expect(await verifyItem(item, s)).toEqual({ kind: "failed", reason: NO_CHANGES_REASON, findings: [] });
    expect(tested).toBe(false);
  });

  it("stops without committing or cleaning when aborted", async () => {
    const { git, calls } = repo();
    const { steps: s, reviewed } = steps(git, { aborted: () => true });

    expect(await verifyItem(item, s)).toEqual({ kind: "aborted" });
    expect(reviewed).toEqual([]);
    expect(calls.some((args) => ["commit", "restore", "clean"].includes(args[0] as string))).toBe(false);
  });

  it("throws, leaving the tree untouched, when the rejected changes cannot be saved", async () => {
    const { git, calls } = repo((args) => (args[0] === "write-tree" ? { code: 128, stderr: "fatal: index broken" } : undefined));
    const { steps: s } = steps(git, { review: async () => changes });

    await expect(verifyItem(item, s)).rejects.toThrow("could not save the changes of AUTH-1");
    expect(calls.some((args) => args[0] === "clean")).toBe(false);
  });

  it("refuses a project that is not a git repository", async () => {
    const { git } = fakeGit(() => ({ code: 128, stderr: "fatal: not a git repository" }));
    const { steps: s } = steps(git);

    await expect(verifyItem(item, s)).rejects.toThrow("the project is not a git repository");
  });
});

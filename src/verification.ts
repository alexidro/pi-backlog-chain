import type { Executor, ReviewConfig } from "./config.ts";
import { renderTemplate } from "./executor.ts";
import {
  checkRepository,
  commitMessage,
  commitStaged,
  readStagedDiff,
  saveAndClean,
  stageChanges,
  type GitExec,
} from "./git.ts";

/** Tools of the final reviewer process: read-only. */
export const REVIEWER_TOOLS = "read,grep,find,ls";
/** Message passed after the prompt file, which carries the spec, the test output and the diff. */
export const REVIEWER_MESSAGE = "Review the change described in the attached file and end with the verdict block it asks for.";
/** How long `testCommand` may run before it is killed and the attempt fails. */
export const TEST_TIMEOUT_MS = 30 * 60 * 1000;
/** How long the final reviewer may run before it is killed and the attempt is rejected. */
export const REVIEW_TIMEOUT_MS = 30 * 60 * 1000;
/** Longest diff put in the reviewer prompt; the reviewer can read the files for the rest. */
export const MAX_DIFF_CHARS = 80_000;
/** Longest test output put in the reviewer prompt (its tail). */
export const MAX_TEST_OUTPUT_CHARS = 20_000;
/** Longest test output kept as a finding of a failed attempt (its tail). */
export const MAX_TEST_FINDING_CHARS = 3_000;

/** Keeps the start of `text`, with a visible marker when something is cut. */
export function truncateEnd(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n[... ${text.length - max} more characters truncated ...]`;
}

/** Keeps the end of `text`, with a visible marker when something is cut. */
export function truncateStart(text: string, max: number): string {
  if (text.length <= max) return text;
  return `[... ${text.length - max} earlier characters truncated ...]\n${text.slice(text.length - max)}`;
}

/** Arguments of the final reviewer: `pi -p --no-session --tools read,grep,find,ls [--model M] [--thinking T] @<prompt>`. */
export function reviewerArgs(review: ReviewConfig, promptFile: string): string[] {
  return [
    "-p",
    "--no-session",
    "--tools",
    REVIEWER_TOOLS,
    ...(review.model ? ["--model", review.model] : []),
    ...(review.thinking ? ["--thinking", review.thinking] : []),
    `@${promptFile}`,
    REVIEWER_MESSAGE,
  ];
}

/** `pi.exec` runs no shell, so `testCommand` (one string, possibly with pipes or `&&`) goes through `sh -c`. */
export function testCommandArgs(testCommand: string): { readonly command: string; readonly args: string[] } {
  return { command: "sh", args: ["-c", testCommand] };
}

/** Outcome of `testCommand`. `output` is stdout followed by stderr. */
export interface TestRun {
  readonly command: string;
  readonly code: number;
  /** Killed by the timeout, an abort or too much output. */
  readonly killed: boolean;
  readonly output: string;
}

export const testsPassed = (test: TestRun): boolean => test.code === 0 && !test.killed;

export interface ReviewInput {
  readonly id: string;
  readonly spec: string;
  readonly diff: string;
  readonly test: TestRun;
}

/** The reviewer prompt from `templates/review.md`; long diffs and test outputs are cut with a visible marker. */
export function reviewerPrompt(template: string, input: ReviewInput): string {
  return renderTemplate(template, {
    ITEM_ID: input.id,
    SPEC: input.spec.trimEnd(),
    TEST_COMMAND: input.test.command,
    TEST_OUTPUT: truncateStart(input.test.output.trimEnd(), MAX_TEST_OUTPUT_CHARS),
    DIFF: truncateEnd(input.diff.trimEnd(), MAX_DIFF_CHARS),
  });
}

export interface Verdict {
  readonly approved: boolean;
  readonly findings: readonly string[];
}

const VERDICT_LINE = /^VERDICT:\s*(approved|changes)$/i;
const rejected = (finding: string): Verdict => ({ approved: false, findings: [finding] });

/**
 * Parses the reviewer's answer. It must contain exactly one `VERDICT: approved|changes` line; findings are the `- `
 * lines after a `FINDINGS:` line that follows it. Anything else (no verdict, several, `changes` without findings)
 * is a rejection.
 */
export function parseVerdict(answer: string): Verdict {
  const lines = answer.split(/\r?\n/).map((line) => line.trim());
  const verdicts = lines.flatMap((line, index) => {
    const match = VERDICT_LINE.exec(line);
    return match ? [{ index, approved: (match[1] as string).toLowerCase() === "approved" }] : [];
  });
  if (verdicts.length === 0) return rejected("the final reviewer gave no verdict line (VERDICT: approved|changes)");
  if (verdicts.length > 1) return rejected("the final reviewer gave more than one verdict line");
  const verdict = verdicts[0] as { index: number; approved: boolean };
  const rest = lines.slice(verdict.index + 1);
  const header = rest.findIndex((line) => /^FINDINGS:$/i.test(line));
  const findings =
    header === -1
      ? []
      : rest
          .slice(header + 1)
          .filter((line) => line.startsWith("- "))
          .map((line) => line.slice(2).trim())
          .filter((line) => line !== "");
  if (!verdict.approved && findings.length === 0) {
    return rejected("the final reviewer requested changes without listing findings");
  }
  return { approved: verdict.approved, findings };
}

/** Result of the reviewer process, as returned by `pi.exec`. */
export interface ReviewerRun {
  readonly code: number;
  readonly killed: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** The verdict of a reviewer run: a killed or failing process is a rejection. */
export function reviewerVerdict(run: ReviewerRun): Verdict {
  if (run.killed) return rejected("the final reviewer was stopped before answering (timeout or abort)");
  if (run.code !== 0) {
    const detail = truncateStart(run.stderr.trim() || run.stdout.trim(), 500) || "no output";
    return rejected(`the final reviewer exited with code ${run.code}: ${detail}`);
  }
  return parseVerdict(run.stdout);
}

export interface ReviewPolicy {
  readonly enabled: boolean;
  /** Set when the configuration asked for something that is not honored. */
  readonly warning?: string;
}

/**
 * `review.enabled: false` is honored only with the `pi-subagents` executor, which has a reviewer of its own. With
 * `direct` nobody else checks the work, so the final review stays on and a warning says the setting is ignored.
 */
export function reviewPolicy(review: ReviewConfig, executor: Exclude<Executor, "auto">): ReviewPolicy {
  if (review.enabled || executor === "pi-subagents") return { enabled: review.enabled };
  return {
    enabled: true,
    warning: "review.enabled: false is ignored with the direct executor: the final review stays on",
  };
}

export type Decision =
  | { readonly kind: "commit" }
  | { readonly kind: "fail"; readonly reason: string; readonly findings: readonly string[] };

function testFailure(test: TestRun): Decision {
  const how = test.killed ? "was stopped (timeout, abort or too much output)" : `exited with code ${test.code}`;
  const tail = truncateStart(test.output.trimEnd(), MAX_TEST_FINDING_CHARS) || "(no output)";
  return { kind: "fail", reason: `tests failed: \`${test.command}\` ${how}`, findings: [`Test output:\n${tail}`] };
}

/**
 * Decision table: failing tests reject the attempt whatever the review says; with passing tests the attempt is
 * committed when the review is off (`verdict` undefined) or approves, rejected with its findings otherwise.
 */
export function decide(test: TestRun, verdict: Verdict | undefined): Decision {
  if (!testsPassed(test)) return testFailure(test);
  if (!verdict || verdict.approved) return { kind: "commit" };
  return { kind: "fail", reason: `final review requested changes: ${verdict.findings[0] ?? "no findings"}`, findings: verdict.findings };
}

/** Reason of an accepted report with nothing to commit. */
export const NO_CHANGES_REASON = "no changes to commit";

/** What verification needs from the outside world; the extension passes `pi.exec` behind each step. */
export interface VerificationSteps {
  readonly git: GitExec;
  /** Paths never committed, saved or cleaned (see `chainOwnedPaths`). */
  readonly excluded: readonly string[];
  runTests(): Promise<TestRun>;
  /** The final review of the staged diff; undefined when the review is off. */
  readonly review?: (diff: string, test: TestRun) => Promise<Verdict>;
  /** True once the tool call was aborted: verification stops and records nothing. */
  aborted(): boolean;
}

export type VerificationResult =
  | { readonly kind: "passed"; readonly commit: string }
  | {
      readonly kind: "failed";
      readonly reason: string;
      readonly findings: readonly string[];
      /** Branch holding the rejected changes; absent when there was nothing to save. */
      readonly failedBranch?: string;
    }
  /** Aborted before anything was committed or cleaned: the tree is left as it is. */
  | { readonly kind: "aborted" };

/**
 * Verifies an item reported as implemented: stages its changes, runs the tests, asks the final reviewer, then
 * commits the item or saves the changes on `chain/failed/<ID>-<attempt>` and restores a clean tree. Throws when git
 * fails in a way that could lose changes (see `saveAndClean`).
 */
export async function verifyItem(
  item: { readonly id: string; readonly summary: string; readonly attempt: number },
  steps: VerificationSteps,
): Promise<VerificationResult> {
  await checkRepository(steps.git);
  if (!(await stageChanges(steps.git, steps.excluded))) return { kind: "failed", reason: NO_CHANGES_REASON, findings: [] };
  const diff = await readStagedDiff(steps.git, steps.excluded);

  const test = await steps.runTests();
  if (steps.aborted()) return { kind: "aborted" };
  const verdict = testsPassed(test) && steps.review ? await steps.review(diff, test) : undefined;
  if (steps.aborted()) return { kind: "aborted" };

  let decision = decide(test, verdict);
  if (decision.kind === "commit") {
    const committed = await commitStaged(steps.git, commitMessage(item.id, item.summary));
    if (committed.ok) return { kind: "passed", commit: committed.commit };
    decision = { kind: "fail", reason: committed.error, findings: [committed.error] };
  }
  const saved = await saveAndClean(steps.git, steps.excluded, item.id, item.attempt);
  return {
    kind: "failed",
    reason: decision.reason,
    findings: decision.findings,
    ...(saved.kind === "saved" ? { failedBranch: saved.branch } : {}),
  };
}

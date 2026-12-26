import type { Executor, ReviewConfig } from "./config.ts";
import { renderTemplate } from "./executor.ts";
import { classifyError, type ErrorClass } from "./retry.ts";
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

/**
 * Arguments of the final reviewer: `pi --mode json --no-session --tools read,grep,find,ls [--model M] [--thinking T]
 * @<prompt>`. JSON mode runs the prompt once like `-p`, and its events carry the usage of each response, so the
 * reviewer's cost counts for the chain caps (see `parseReviewerEvents`).
 */
export function reviewerArgs(review: ReviewConfig, promptFile: string): string[] {
  return [
    "--mode",
    "json",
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
  /** The item's notes file (`/backlog-chain-note`), when the operator gave notes. */
  readonly notes?: string;
  readonly diff: string;
  readonly test: TestRun;
}

/** The operator's notes for the reviewer: they may change what the spec asks, so the change is judged against both. */
function reviewNotes(input: ReviewInput): string {
  if (input.notes === undefined || input.notes.trim() === "") return "";
  return [
    "## Operator notes",
    "",
    "The operator gave these notes while the item was being implemented. They refine the spec: judge the change against the spec and these notes together.",
    "",
    `<notes id="${input.id}">`,
    input.notes.trimEnd(),
    "</notes>",
    "",
    "",
  ].join("\n");
}

/** The reviewer prompt from `templates/review.md`; long diffs and test outputs are cut with a visible marker. */
export function reviewerPrompt(template: string, input: ReviewInput): string {
  return renderTemplate(template, {
    ITEM_ID: input.id,
    SPEC: input.spec.trimEnd(),
    NOTES: reviewNotes(input),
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

/** The usage of one reviewer response, as Pi's JSON events give it; the extension records it with `pi.appendUsage`. */
export interface ReviewerUsage {
  readonly provider: string;
  readonly model: string;
  readonly usage: { readonly cost: { readonly total: number } };
}

/** What the reviewer's JSON event stream says: its final answer, the error it stopped on, and the usage of each response. */
export interface ReviewerEvents {
  /** The text of the last assistant message. */
  readonly answer: string;
  /** The error message of the last assistant message, when it stopped with an error. */
  readonly error?: string;
  readonly usages: readonly ReviewerUsage[];
}

interface AssistantEventMessage {
  readonly role: "assistant";
  readonly content?: unknown;
  readonly provider?: unknown;
  readonly model?: unknown;
  readonly usage?: { readonly cost?: { readonly total?: unknown } };
  readonly stopReason?: unknown;
  readonly errorMessage?: unknown;
}

const assistantOf = (line: string): AssistantEventMessage | undefined => {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof event !== "object" || event === null) return undefined;
  const { type, message } = event as { type?: unknown; message?: { role?: unknown } };
  return type === "message_end" && message?.role === "assistant" ? (message as AssistantEventMessage) : undefined;
};

const textOf = (content: unknown): string =>
  Array.isArray(content)
    ? content
        .filter((block): block is { type: "text"; text: string } => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n")
    : typeof content === "string"
      ? content
      : "";

/** Reads the JSONL events of `pi --mode json`: each assistant `message_end`, the last of which holds the answer. */
export function parseReviewerEvents(stdout: string): ReviewerEvents {
  const messages = stdout.split("\n").flatMap((line) => {
    const message = assistantOf(line.replace(/\r$/, ""));
    return message ? [message] : [];
  });
  const usages = messages.flatMap((message): ReviewerUsage[] => {
    const total = message.usage?.cost?.total;
    if (typeof message.provider !== "string" || typeof message.model !== "string" || typeof total !== "number") return [];
    return [{ provider: message.provider, model: message.model, usage: message.usage as ReviewerUsage["usage"] }];
  });
  const last = messages.at(-1);
  if (!last) return { answer: "", usages };
  const answer = textOf(last.content);
  if (last.stopReason !== "error") return { answer, usages };
  const error = typeof last.errorMessage === "string" && last.errorMessage.trim() !== "" ? last.errorMessage : "unknown error";
  return { answer, error, usages };
}

/** True when stdout holds at least one JSON event: the reviewer's session started. */
const hasEvents = (stdout: string): boolean =>
  stdout.split("\n").some((line) => {
    try {
      const event: unknown = JSON.parse(line);
      return typeof event === "object" && event !== null && typeof (event as { type?: unknown }).type === "string";
    } catch {
      return false;
    }
  });

/**
 * The account error that kept the reviewer from answering: the error of its last response, or its stderr when it
 * failed before its session started (such as "No API key found"). Its stdout is never read here: in JSON mode it holds
 * the prompt, the diff and the files the reviewer read, whose text says nothing about the account.
 */
function reviewerAccountError(run: ReviewerRun, events: ReviewerEvents): string | undefined {
  if (events.error !== undefined) return events.error;
  if (run.code === 0 || hasEvents(run.stdout)) return undefined;
  const stderr = truncateStart(run.stderr.trim(), 500);
  return stderr === "" ? undefined : stderr;
}

/** The verdict of a reviewer run: a killed process, an error or a failing exit is a rejection. */
export function reviewerVerdict(run: ReviewerRun): Verdict {
  if (run.killed) return rejected("the final reviewer was stopped before answering (timeout or abort)");
  const events = parseReviewerEvents(run.stdout);
  if (events.error !== undefined) return rejected(`the final reviewer stopped with an error: ${truncateStart(events.error, 500)}`);
  if (run.code !== 0) {
    const detail = truncateStart(run.stderr.trim() || events.answer.trim(), 500) || "no output";
    return rejected(`the final reviewer exited with code ${run.code}: ${detail}`);
  }
  return parseVerdict(events.answer);
}

/** A reviewer that could not run because of a quota block or an unrecoverable error: no verdict, no attempt counted. */
export interface ReviewerBlock {
  readonly cause: string;
  readonly error: Exclude<ErrorClass, { kind: "other" }>;
}

/**
 * The quota block or unrecoverable error (credentials, billing) that kept the reviewer from answering, if any: the
 * chain then freezes or stops instead of rejecting the item. Any other failure is a rejection (`reviewerVerdict`).
 */
export function reviewerBlock(run: ReviewerRun, now: string): ReviewerBlock | undefined {
  if (run.killed) return undefined;
  const cause = reviewerAccountError(run, parseReviewerEvents(run.stdout));
  if (cause === undefined) return undefined;
  const error = classifyError(cause, undefined, now);
  return error.kind === "other" ? undefined : { cause, error };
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

/** How many times an item's outcome is written to the state before the chain gives up. */
export const RECORD_ATTEMPTS = 3;
/** Pause between two attempts to write an item's outcome. */
export const RECORD_RETRY_PAUSE_MS = 500;

/**
 * Runs `write` until it succeeds, at most `attempts` times with a pause of `pauseMs` between two of them, and
 * returns its result; throws the last error when every attempt fails. Once an item is committed its outcome must
 * reach the state, so a transient failure (a locked or busy file) gets another chance.
 */
export async function retryWrite<T>(
  write: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  attempts: number = RECORD_ATTEMPTS,
  pauseMs: number = RECORD_RETRY_PAUSE_MS,
): Promise<T> {
  let lastError: unknown = new Error("no write attempted");
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await write();
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(pauseMs);
    }
  }
  throw lastError;
}

/** The writes of a committed item's outcome, computed once beforehand: the state, then `backlog.md` from it. */
export interface CommittedOutcomeWrites {
  readonly saveState: () => Promise<void>;
  readonly regenerateBacklog: () => Promise<void>;
}

/**
 * How the writes of a committed item's outcome ended. `backlog_failed`: the state is written, only `backlog.md` is
 * stale, and it is regenerated at the next session start. `state_failed`: nothing is recorded.
 */
export type CommittedOutcomeWrite =
  | { readonly kind: "written" }
  | { readonly kind: "backlog_failed"; readonly error: unknown }
  | { readonly kind: "state_failed"; readonly error: unknown };

/**
 * Writes a committed item's outcome: the state, then `backlog.md`, each retried on its own with `retryWrite`. Only
 * the writes are retried, never the outcome: once the state is written the item is recorded, and recomputing the
 * outcome on that state would reject the report as already recorded.
 */
export async function writeCommittedOutcome(
  writes: CommittedOutcomeWrites,
  sleep: (ms: number) => Promise<void>,
): Promise<CommittedOutcomeWrite> {
  try {
    await retryWrite(writes.saveState, sleep);
  } catch (error) {
    return { kind: "state_failed", error };
  }
  try {
    await retryWrite(writes.regenerateBacklog, sleep);
  } catch (error) {
    return { kind: "backlog_failed", error };
  }
  return { kind: "written" };
}

/** Why the chain stops when an item is committed but its outcome could not be recorded in the state. */
export function unrecordedCommitMessage(id: string, commit: string, stateFile: string, error: string): string {
  return (
    `${id} is committed as ${commit}, but its outcome could not be recorded in ${stateFile} (${error}). ` +
    `${id} is still in_progress there: reconcile ${stateFile} with commit ${commit} before running /backlog-chain-start, ` +
    `which would otherwise close ${id} as an interrupted attempt`
  );
}

/**
 * Why the chain stops when files are still changed after an item's commit: files written after the changes were
 * staged, by the tests or the reviewer. The next item's commit would take them, so the operator must decide.
 */
export function changedAfterCommitMessage(id: string, commit: string, files: readonly string[]): string {
  return (
    `${id} is committed as ${commit}, but files outside the chain files are still changed after the commit ` +
    `(${files.join(", ")}), probably written by the tests: add them to .gitignore if they are generated, ` +
    `otherwise commit or remove them, then run /backlog-chain-start`
  );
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

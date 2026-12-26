import type { SessionMarker } from "./marker.ts";
import { clearItemState, setItemState, type ChainState, type ItemState, type StoredStatus } from "./state.ts";

/** Statuses a session may report for an item. `in_progress` is set by the extension only. */
export const REPORT_STATUSES = ["done", "built_awaiting_check", "blocked_decision", "failed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/** Arguments of the `chain_report` tool: every field is mandatory. */
export interface ChainReport {
  readonly item: string;
  readonly status: ReportStatus;
  readonly summary: string;
  readonly decisions: readonly string[];
  readonly manual_checks: readonly string[];
  readonly open_questions: readonly string[];
  readonly files: readonly string[];
}

/** Reason stored when a session ends while one of its items is still `in_progress`. */
export const MISSING_REPORT_REASON = "session ended without a valid chain_report";
/** Reason stored for the unreported items of a paused batch session when `/backlog-chain-start` runs in it. */
export const CLOSED_BY_START_REASON = "batch closed by /backlog-chain-start before the item was reported";
/** Reason stored for items left `in_progress` by a chain that stopped (crash, quit) before they were reported. */
export const INTERRUPTED_REASON = "interrupted: the chain stopped before the item was reported";
/** Start of the reason stored for the items of a batch session whose kickoff message could not be sent. */
export const KICKOFF_FAILED_REASON = "could not send the kickoff";

export const kickoffFailedReason = (message: string): string => `${KICKOFF_FAILED_REASON}: ${message}`;
/**
 * Start of the reason stored on the `in_progress` items of a batch whose run ended on an unrecoverable error
 * (credentials, billing): the chain stopped on them and no attempt was counted.
 */
export const UNRECOVERABLE_REASON = "stopped by an unrecoverable error";

export const unrecoverableReason = (cause: string): string => `${UNRECOVERABLE_REASON}: ${cause}`;

/** Records on the given `in_progress` items the unrecoverable error that stopped the chain; attempts stay as they are. */
export function markUnrecoverable(state: ChainState, ids: readonly string[], cause: string, now: string): ChainState {
  return ids.reduce((next, id) => {
    const entry = next.items[id];
    if (entry?.status !== "in_progress") return next;
    return setItemState(next, id, { ...entry, reason: unrecoverableReason(cause), updatedAt: now });
  }, state);
}

const stoppedByUnrecoverable = (entry: ItemState | undefined): boolean =>
  entry?.status === "in_progress" && (entry.reason?.startsWith(UNRECOVERABLE_REASON) ?? false);

/**
 * True when every item of a session's batch was closed because its kickoff could not be sent: the session never
 * worked on the batch, so settling it later (after an operator prompt) must not continue the chain.
 */
export function kickoffFailed(state: ChainState, ids: readonly string[]): boolean {
  return (
    ids.length > 0 &&
    ids.every((id) => {
      const entry = state.items[id];
      return entry?.status === "failed" && (entry.reason?.startsWith(KICKOFF_FAILED_REASON) ?? false);
    })
  );
}

export type ReportCheck = { readonly ok: true } | { readonly ok: false; readonly error: string };

export type ReportOutcome =
  | { readonly ok: true; readonly state: ChainState; readonly recorded: StoredStatus }
  | { readonly ok: false; readonly error: string };

/** Ids of the items in the current batch: those stored as `in_progress`, sorted. */
export function currentBatch(state: ChainState): string[] {
  return Object.entries(state.items)
    .filter(([, entry]) => entry.status === "in_progress")
    .map(([id]) => id)
    .sort();
}

/** Marks the batch items `in_progress`, keeping their previous attempt count. */
export function startBatch(state: ChainState, ids: readonly string[], now: string): ChainState {
  return ids.reduce(
    (next, id) => setItemState(next, id, { status: "in_progress", attempts: next.items[id]?.attempts ?? 0, updatedAt: now }),
    state,
  );
}

/** Puts the batch items back to their entries in `previous`, for a batch whose session never started. */
export function revertBatch(state: ChainState, ids: readonly string[], previous: ChainState): ChainState {
  return ids.reduce((next, id) => {
    const before = previous.items[id];
    return before ? setItemState(next, id, before) : clearItemState(next, id);
  }, state);
}

const batchList = (state: ChainState): string => {
  const ids = currentBatch(state);
  return ids.length > 0 ? `current batch: ${ids.join(", ")}` : "no batch is in progress";
};

/** A report is accepted only for an item of the batch the session was opened for (its marker). */
export function validateBatchMember(batchItems: readonly string[], item: string): ReportCheck {
  if (batchItems.includes(item)) return { ok: true };
  return { ok: false, error: `${item} is not an item of this session's batch (${batchItems.join(", ")})` };
}

/** A report is accepted only for an item of the current batch that has not been reported yet. */
export function validateReport(state: ChainState, report: ChainReport): ReportCheck {
  if (!(REPORT_STATUSES as readonly string[]).includes(report.status)) {
    return { ok: false, error: `status must be one of ${REPORT_STATUSES.join(", ")}` };
  }
  if (state.items[report.item]?.status !== "in_progress") {
    return { ok: false, error: `${report.item} is not an unreported item of the current batch (${batchList(state)})` };
  }
  return { ok: true };
}

const joinedOr = (entries: readonly string[], fallback: string): string =>
  entries.length > 0 ? entries.join("; ") : fallback;

function reportReason(status: StoredStatus, report: ChainReport): string | undefined {
  switch (status) {
    case "blocked_decision":
      return joinedOr(report.open_questions, report.summary);
    case "built_awaiting_check":
      return joinedOr(report.manual_checks, report.summary);
    case "failed":
      return report.summary;
    default:
      return undefined;
  }
}

/**
 * Records a report: the item takes the reported status and one more attempt.
 * `done` means no manual checks, so `done` for an item whose spec has `manual_check: true`, or with a
 * non-empty `manual_checks`, is recorded as `built_awaiting_check`.
 */
export function applyReport(state: ChainState, report: ChainReport, manualCheck: boolean, now: string): ReportOutcome {
  const check = validateReport(state, report);
  if (!check.ok) return check;
  const awaitsCheck = manualCheck || report.manual_checks.length > 0;
  const recorded: StoredStatus = report.status === "done" && awaitsCheck ? "built_awaiting_check" : report.status;
  const reason = reportReason(recorded, report);
  const attempts = (state.items[report.item]?.attempts ?? 0) + 1;
  const next = setItemState(state, report.item, {
    status: recorded,
    attempts,
    updatedAt: now,
    ...(reason ? { reason } : {}),
  });
  return { ok: true, state: next, recorded };
}

/** Outcome of the extension's own verification of a report (see `verifyItem`). */
export type ReportVerification =
  | { readonly kind: "passed"; readonly commit: string }
  | {
      readonly kind: "failed";
      readonly reason: string;
      readonly findings: readonly string[];
      readonly failedBranch?: string;
    };

/**
 * Records a verified report, with one more attempt like `applyReport`: a passed verification keeps the recorded
 * status and stores the commit; a failed one makes the attempt `failed`, with the reason, the findings for the next
 * attempt and the branch holding the rejected changes.
 */
export function applyVerification(
  state: ChainState,
  report: ChainReport,
  manualCheck: boolean,
  verification: ReportVerification,
  now: string,
): ReportOutcome {
  const outcome = applyReport(state, report, manualCheck, now);
  if (!outcome.ok) return outcome;
  const entry = outcome.state.items[report.item] as ItemState;
  if (verification.kind === "passed") {
    return { ...outcome, state: setItemState(outcome.state, report.item, { ...entry, commit: verification.commit }) };
  }
  const failed: ItemState = {
    status: "failed",
    reason: verification.reason,
    attempts: entry.attempts,
    updatedAt: now,
    findings: verification.findings,
    ...(verification.failedBranch ? { failedBranch: verification.failedBranch } : {}),
  };
  return { ok: true, state: setItemState(outcome.state, report.item, failed), recorded: "failed" };
}

/**
 * What the agent reads after a report: what was recorded and, when the item was rejected or its changes were saved,
 * where they went and that it must move on. `savedBranch` is the branch of an unverified (`blocked_decision`,
 * `failed`) report's changes.
 */
export function reportResultText(
  report: ChainReport,
  recorded: StoredStatus,
  verification: ReportVerification | undefined,
  savedBranch: string | undefined,
): string {
  const recordedText = recorded === report.status ? recorded : `${recorded} (manual checks are pending)`;
  const resetText = (branch: string) =>
    `Its changes are saved on the branch ${branch} and the working tree was reset to the last commit.`;
  if (verification?.kind === "passed") {
    return `${report.item} passed verification: committed as ${verification.commit.slice(0, 12)} and recorded as ${recordedText}.`;
  }
  if (verification?.kind === "failed") {
    const findings = verification.findings.map((finding) => `\n- ${finding}`).join("");
    const saved = verification.failedBranch ? resetText(verification.failedBranch) : "There were no changes to save.";
    return [
      `${report.item} was rejected and recorded as a failed attempt: ${verification.reason}`,
      ...(findings ? [`Findings:${findings}`] : []),
      `${saved} Do not retry ${report.item} in this session: move on to the next item.`,
    ].join("\n");
  }
  return `Recorded ${report.item} as ${recordedText}.${savedBranch ? ` ${resetText(savedBranch)}` : ""}`;
}

/** Stores on each item the branch that holds the changes of its last attempt. */
export function withFailedBranch(state: ChainState, ids: readonly string[], branch: string): ChainState {
  return ids.reduce((next, id) => {
    const entry = next.items[id];
    return entry ? setItemState(next, id, { ...entry, failedBranch: branch }) : next;
  }, state);
}

/** Closes the given items that are still `in_progress` as failed attempts. `closed` lists them. */
export function closeBatch(
  state: ChainState,
  ids: readonly string[],
  reason: string,
  now: string,
): { readonly state: ChainState; readonly closed: readonly string[] } {
  const closed = ids.filter((id) => state.items[id]?.status === "in_progress");
  const next = closed.reduce(
    (current, id) =>
      setItemState(current, id, { status: "failed", reason, attempts: (current.items[id]?.attempts ?? 0) + 1, updatedAt: now }),
    state,
  );
  return { state: next, closed };
}

/**
 * Reason for a leftover `in_progress` item closed by `/backlog-chain-start`. The extension keeps nothing in memory
 * across sessions, so the current session's marker tells the cases apart: run in the paused batch session that owns
 * the item, the batch was paused in this Pi process; anywhere else, a previous chain stopped before the report.
 */
export function leftoverReason(marker: SessionMarker | undefined, itemId: string): string {
  return marker?.kind === "batch" && marker.items.includes(itemId) ? CLOSED_BY_START_REASON : INTERRUPTED_REASON;
}

/**
 * True when a batch session that starts for this `session_start` reason is live, i.e. the chain works in it: "new"
 * (the chain has just opened it) or "reload" (the same session in the same Pi process). A batch session reopened
 * otherwise ("startup" with `pi -c`, "resume", "fork") only waits for `/backlog-chain-start`: writing to its agent
 * does not restart the chain, and its leftovers are closed as interrupted, since no batch was paused there by this
 * Pi process.
 */
export function isLiveBatchSession(sessionStartReason: string): boolean {
  return sessionStartReason === "new" || sessionStartReason === "reload";
}

/** What `reportGate` needs to know about the session that calls `chain_report`. */
export interface ReportGateInput {
  /** The session is a live batch session (see `isLiveBatchSession`). */
  readonly live: boolean;
  /** The chain goes on from this session (see the `chainActive` flag of the extension). */
  readonly chainActive: boolean;
  /** Why the chain stopped in this session; set only by an error stop, never by a pause (Escape). */
  readonly stopReason?: string;
  /** A freeze file exists: the chain is frozen, in this session or another one. */
  readonly frozen?: boolean;
}

/**
 * Tells the agent that the chain stopped and it must end its turn: a report after an error stop would be verified
 * and committed together with the files or state that caused the stop.
 */
export const STOPPED_REPORT_ERROR =
  "The chain has stopped in this session, so this report was not accepted and nothing was committed: end your turn now without further changes.";

/** Tells the agent that the chain is frozen: nothing may be verified, committed or recorded until it is thawed. */
export const FROZEN_REPORT_ERROR =
  "The chain is frozen, so this report was not accepted and nothing was verified or recorded: end your turn now without further changes. The operator resumes the work with /backlog-chain-thaw.";

/**
 * Decides whether a `chain_report` is accepted: refused while the chain is frozen and after an error stop, which
 * `stopReason` records. A pause (Escape) records no reason and writing to the agent continues the batch, so its
 * reports are accepted; so are those of a reopened (not live) session, which no stop in memory covers.
 */
export function reportGate(input: ReportGateInput): ReportCheck {
  if (input.frozen === true) return { ok: false, error: FROZEN_REPORT_ERROR };
  if (input.stopReason === undefined) return { ok: true };
  return { ok: false, error: `${STOPPED_REPORT_ERROR} Reason: ${input.stopReason}` };
}

export interface ClosedLeftover {
  readonly id: string;
  readonly reason: string;
}

/**
 * Closes every item still `in_progress` as a failed attempt, each with its `leftoverReason`. An item the chain stopped
 * on for an unrecoverable error (see `markUnrecoverable`) is not charged an attempt: it is closed as `failed` with its
 * reason and a retry time of `now`, so the next selection takes it again at once.
 */
export function closeLeftovers(
  state: ChainState,
  marker: SessionMarker | undefined,
  now: string,
): { readonly state: ChainState; readonly closed: readonly ClosedLeftover[] } {
  return currentBatch(state).reduce(
    (result, id) => {
      const entry = result.state.items[id] as ItemState;
      if (stoppedByUnrecoverable(entry)) {
        const reason = entry.reason as string;
        const retried = setItemState(result.state, id, { status: "failed", reason, attempts: entry.attempts, updatedAt: now, retryAt: now });
        return { state: retried, closed: [...result.closed, { id, reason: `${reason}; retried without counting an attempt` }] };
      }
      const reason = leftoverReason(marker, id);
      return { state: closeBatch(result.state, [id], reason, now).state, closed: [...result.closed, { id, reason }] };
    },
    { state, closed: [] as readonly ClosedLeftover[] },
  );
}

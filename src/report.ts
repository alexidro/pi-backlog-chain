import type { SessionMarker } from "./marker.ts";
import { clearItemState, setItemState, type ChainState, type StoredStatus } from "./state.ts";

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

/** True when at least one of the given items is still `in_progress`, i.e. still waiting for its report. */
export function batchInProgress(state: ChainState, ids: readonly string[]): boolean {
  return ids.some((id) => state.items[id]?.status === "in_progress");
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
 * The marker `/backlog-chain-start` passes to `leftoverReason` in a session. At Pi's startup no batch can have been
 * paused in this process, so a batch session reopened then (`pi -c`, `pi --session <file>`) gets no marker and its
 * leftovers are closed as interrupted; after any other session start it is the session's own marker.
 */
export function leftoverMarker(
  marker: SessionMarker | undefined,
  sessionStartReason: string,
): SessionMarker | undefined {
  return sessionStartReason === "startup" ? undefined : marker;
}

export interface ClosedLeftover {
  readonly id: string;
  readonly reason: string;
}

/** Closes every item still `in_progress` as a failed attempt, each with its `leftoverReason`. */
export function closeLeftovers(
  state: ChainState,
  marker: SessionMarker | undefined,
  now: string,
): { readonly state: ChainState; readonly closed: readonly ClosedLeftover[] } {
  return currentBatch(state).reduce(
    (result, id) => {
      const reason = leftoverReason(marker, id);
      return { state: closeBatch(result.state, [id], reason, now).state, closed: [...result.closed, { id, reason }] };
    },
    { state, closed: [] as readonly ClosedLeftover[] },
  );
}
